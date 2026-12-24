import { expect, test, type Page, type Request } from "@playwright/test";
import { mockFlightApi, waitForMapReady } from "./helpers";
import { DEV_URL } from "./ports";

// The sign-in UI (src/ui/profileMenu.ts, section9-hq #261 step 7). Every
// request is mocked; the sign-in links are checked, never followed.

const TOKEN = "xsrf-test-token";
const MERGED_KEY = "flighttracker:profileMerged";
const DESKTOP = { width: 1280, height: 800 };
const PHONE = { width: 390, height: 844 };

/** Requests to /api/profile/** and /api/auth/**. */
function profileRequests(page: Page): Request[] {
  const seen: Request[] = [];
  page.on("request", (r) => {
    const path = new URL(r.url()).pathname;
    if (path.startsWith("/api/profile") || path.startsWith("/api/auth") || path.startsWith("/oauth2")) seen.push(r);
  });
  return seen;
}

function described(seen: Request[]): string[] {
  return seen.map((r) => `${r.method()} ${new URL(r.url()).pathname}`);
}

/**
 * `status` "off" is the flag off ({"enabled":false}); otherwise GET /api/profile
 * answers it with `providers` configured. Signed in (200) has merged before, so no merge runs.
 */
async function open(page: Page, status: 200 | 401 | "off", baseURL: string | undefined, providers = ["google", "github"], path = "/"): Promise<void> {
  await mockFlightApi(page);
  if (status !== "off") await page.route("**/api/auth/providers", (route) => route.fulfill({ json: { enabled: true, providers } }));
  await page.route("**/api/profile", (route) => {
    const method = route.request().method();
    if (method === "DELETE") return route.fulfill({ status: 204 });
    if (status !== 200) return route.fulfill({ status });
    return route.fulfill({ json: { provider: "google", favorites: [], watched: [] } });
  });
  await page.route("**/api/auth/logout", (route) => route.fulfill({ status: 204 }));
  if (status === 200) {
    await page.addInitScript((key) => localStorage.setItem(key, "1"), MERGED_KEY);
    await page.context().addCookies([{ name: "XSRF-TOKEN", value: TOKEN, url: baseURL ?? DEV_URL }]);
  }
  await page.goto(path);
  await waitForMapReady(page);
}

for (const viewport of [DESKTOP, PHONE]) {
  test(`flag off at ${viewport.width}px: no sign-in UI and no further requests`, async ({ page, baseURL }) => {
    await page.setViewportSize(viewport);
    const seen = profileRequests(page);
    await open(page, "off", baseURL);
    await expect.poll(() => seen.length).toBe(1);
    // Asserting that something did not happen: a short fixed wait is the right tool.
    await page.waitForTimeout(500);
    expect(described(seen)).toEqual(["GET /api/auth/providers"]);
    await expect(page.locator(".profile-header-button, .profile-fab, #profile-menu")).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Sign in" })).toHaveCount(0);
  });
}

test("signed out at 1280px: a header Sign in button opens the providers; Escape closes", async ({ page, baseURL }) => {
  await page.setViewportSize(DESKTOP);
  await open(page, 401, baseURL);
  const button = page.locator(".app-header").getByRole("button", { name: "Sign in" });
  await expect(button).toBeVisible();
  await expect(page.locator(".profile-fab")).toBeHidden();

  await button.click();
  const menu = page.getByRole("dialog", { name: "Sign in" });
  await expect(menu).toBeVisible();
  await expect(button).toHaveAttribute("aria-expanded", "true");
  await expect(menu.getByRole("link", { name: "Continue with Google" })).toHaveAttribute("href", "/oauth2/authorization/google");
  await expect(menu.getByRole("link", { name: "Continue with GitHub" })).toHaveAttribute("href", "/oauth2/authorization/github");
  await expect(menu).toContainText("We store a hashed provider id, your favourites and watched flights, and when you signed in");
  await expect(menu.getByRole("link", { name: "Continue with Google" })).toBeFocused();

  await page.keyboard.press("Escape");
  await expect(menu).toBeHidden();
  await expect(button).toBeFocused();
  await expect(button).toHaveAttribute("aria-expanded", "false");
});

test("only the configured providers are offered", async ({ page, baseURL }) => {
  await page.setViewportSize(DESKTOP);
  await open(page, 401, baseURL, ["github"]);
  await page.locator(".app-header").getByRole("button", { name: "Sign in" }).click();
  const menu = page.getByRole("dialog", { name: "Sign in" });
  await expect(menu.getByRole("link", { name: "Continue with GitHub" })).toHaveAttribute("href", "/oauth2/authorization/github");
  await expect(menu.getByRole("link", { name: "Continue with Google" })).toHaveCount(0);
});

test("signed out at 390px: a circle button opens a bottom sheet; tapping out closes it", async ({ page, baseURL }) => {
  await page.setViewportSize(PHONE);
  await open(page, 401, baseURL);
  await expect(page.locator(".profile-header-button")).toBeHidden();
  const fab = page.locator(".profile-fab");
  await expect(fab).toBeVisible();
  await expect(fab).toHaveAccessibleName("Sign in");
  const fabBox = await fab.boundingBox();
  expect(fabBox?.width).toBe(48);
  expect(fabBox?.height).toBe(48);

  await fab.click();
  const sheet = page.getByRole("dialog", { name: "Sign in" });
  await expect(sheet).toBeVisible();
  await expect(sheet).toHaveAttribute("aria-modal", "true");
  await expect(sheet.getByRole("link", { name: "Continue with GitHub" })).toBeVisible();
  await expect
    .poll(async () => {
      const box = await sheet.boundingBox();
      return box ? [Math.round(box.x), Math.round(box.width), Math.round(box.y + box.height)] : null;
    })
    .toEqual([0, PHONE.width, PHONE.height]);

  await page.mouse.click(PHONE.width / 2, 200);
  await expect(sheet).toBeHidden();

  await fab.click();
  await expect(sheet).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(sheet).toBeHidden();
  await expect(fab).toBeFocused();
});

test("signed in: export links to the export endpoint; sign out POSTs with the CSRF header", async ({ page, baseURL }) => {
  await page.setViewportSize(DESKTOP);
  const seen = profileRequests(page);
  await open(page, 200, baseURL);
  const button = page.locator(".app-header").getByRole("button", { name: "Account: signed in with Google" });
  await expect(button).toHaveText("Google");

  await button.click();
  const menu = page.getByRole("dialog", { name: "Signed in with Google" });
  await expect(menu).toContainText("Synced to your Google account.");
  await expect(menu).toContainText("We store a hashed provider id");

  // A download link; not clicked, because Chromium sends downloads past page.route.
  const exportLink = menu.getByRole("link", { name: "Export my data" });
  await expect(exportLink).toHaveAttribute("href", "/api/profile/export");
  await expect(exportLink).toHaveAttribute("download", /\.json$/);

  await menu.getByRole("button", { name: "Sign out" }).click();
  await expect(page.locator(".app-header").getByRole("button", { name: "Sign in" })).toBeVisible();
  await expect(menu).toBeHidden();
  const logout = seen.find((r) => new URL(r.url()).pathname === "/api/auth/logout");
  expect(logout?.method()).toBe("POST");
  expect(logout?.headers()["x-xsrf-token"]).toBe(TOKEN);
});

test("signed in: delete account asks to confirm, then sends DELETE /api/profile with the CSRF header", async ({ page, baseURL }) => {
  await page.setViewportSize(PHONE);
  const seen = profileRequests(page);
  await open(page, 200, baseURL);
  const fab = page.locator(".profile-fab");
  await expect(fab).toHaveAccessibleName("Account: signed in with Google");
  await fab.click();
  const sheet = page.getByRole("dialog", { name: "Signed in with Google" });

  await sheet.getByRole("button", { name: "Delete account" }).click();
  const view = page.getByRole("dialog", { name: "Delete account?" });
  await expect(view).toContainText("Delete your account and the favourites and watched flights saved in it? This cannot be undone.");
  const confirm = view.getByRole("button", { name: "Yes, delete my account" });
  await expect(view.getByRole("button", { name: "Cancel" })).toBeFocused();
  await view.getByRole("button", { name: "Cancel" }).click();
  await expect(sheet.getByRole("button", { name: "Close" })).toBeFocused();
  // Asserting that something did not happen: a short fixed wait is the right tool.
  await page.waitForTimeout(300);
  expect(described(seen).filter((r) => r.startsWith("DELETE"))).toEqual([]);

  await sheet.getByRole("button", { name: "Delete account" }).click();
  await confirm.click();
  await expect(fab).toHaveAccessibleName("Sign in");
  await expect(page.locator("#profile-menu")).toBeHidden();
  const del = seen.find((r) => r.method() === "DELETE");
  expect(new URL(del!.url()).pathname).toBe("/api/profile");
  expect(del?.headers()["x-xsrf-token"]).toBe(TOKEN);
});

for (const viewport of [DESKTOP, PHONE]) {
  test(`after a failed sign-in at ${viewport.width}px the menu opens and says so, once`, async ({ page, baseURL }) => {
    await page.setViewportSize(viewport);
    await open(page, 401, baseURL, undefined, "/?error");
    const menu = page.getByRole("dialog", { name: "Sign in" });
    await expect(menu.getByRole("status")).toHaveText("Sign-in did not finish. Please try again.");
    await expect(menu.getByRole("link", { name: "Continue with Google" })).toBeVisible();
    expect(new URL(page.url()).search).toBe("");
  });

  test(`the menu links to the privacy page at ${viewport.width}px`, async ({ page, baseURL }) => {
    await page.setViewportSize(viewport);
    await open(page, 401, baseURL);
    await page.getByRole("button", { name: "Sign in" }).click();
    await page.getByRole("dialog", { name: "Sign in" }).getByRole("link", { name: "Privacy" }).click();
    await expect(page.getByRole("heading", { level: 1, name: "Privacy" })).toBeVisible();
  });
}
