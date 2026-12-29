import { expect, test, type Page } from "@playwright/test";
import { mockFlightApi, mockSignIn, waitForMapReady, type MockProfile, type ProfileLists } from "./helpers";
import { DEV_URL } from "./ports";

// Signing in from the iOS home-screen app (src/ui/profileMenu.ts): the provider's
// page can end in Safari, which shows a code to type in the app.

const CODE = "12345678";
const TOKEN = "xsrf-test-token";

interface Claim {
  code: string;
  token: string | undefined;
}

/** The app opened at a phone's size, signed out, with POST /api/auth/claim mocked; `answer` overrides its status. */
async function openApp(page: Page, options: { standalone?: boolean; offered?: string[]; lists?: ProfileLists } = {}) {
  const { standalone = true, offered = ["google", "github"], lists = {} } = options;
  await page.setViewportSize({ width: 390, height: 844 });
  if (standalone) await page.addInitScript(() => Object.defineProperty(navigator, "standalone", { value: true }));
  await mockFlightApi(page);
  const profile: MockProfile = await mockSignIn(page, lists, false);
  profile.offered = offered;
  const claims: Claim[] = [];
  const server: { claims: Claim[]; answer: number | null; profile: MockProfile } = { claims, answer: null, profile };
  await page.route("**/api/auth/claim", (route) => {
    const request = route.request();
    const { code } = request.postDataJSON() as { code: string };
    claims.push({ code, token: request.headers()["x-xsrf-token"] });
    const status = server.answer ?? (code === CODE ? 204 : 400);
    if (status === 204) profile.signedIn = true;
    return route.fulfill({ status });
  });
  // The provider's page opens over the app, which stays as it is.
  await page.route("**/oauth2/authorization/**", (route) => route.fulfill({ status: 204 }));
  await page.context().addCookies([{ name: "XSRF-TOKEN", value: TOKEN, url: DEV_URL }]);
  await page.goto("/");
  await waitForMapReady(page);
  return server;
}

const sheet = (page: Page) => page.locator("#profile-menu");
const codeField = (page: Page) => sheet(page).getByRole("textbox", { name: "Type it here" });
const submit = (page: Page) => sheet(page).getByRole("button", { name: "Sign in" });

async function startSignIn(page: Page): Promise<void> {
  await page.locator(".profile-fab").click();
  const started = page.waitForRequest("**/oauth2/authorization/google?app");
  await sheet(page).getByRole("link", { name: "Continue with Google" }).click();
  await started;
  await expect(codeField(page)).toBeVisible();
}

test("the code Safari shows signs the app in", async ({ page }) => {
  const server = await openApp(page);
  await page.locator(".profile-fab").click();
  await expect(sheet(page).getByRole("link", { name: "Continue with Google" })).toHaveAttribute("href", "/oauth2/authorization/google?app");
  await expect(codeField(page)).toHaveCount(0);
  await page.keyboard.press("Escape");

  await startSignIn(page);
  await codeField(page).fill("1234 5678");
  await submit(page).click();
  await expect(page.locator(".profile-fab")).toHaveAccessibleName("Account: signed in with Google");
  await expect(sheet(page)).toBeHidden();
  expect(server.claims).toEqual([{ code: CODE, token: TOKEN }]);

  // Signed out again, the old sign-in is not asked about.
  await page.locator(".profile-fab").click();
  await sheet(page).getByRole("button", { name: "Sign out" }).click();
  await expect(page.locator(".profile-fab")).toHaveAccessibleName("Sign in");
  await page.locator(".profile-fab").click();
  await expect(sheet(page).getByRole("link", { name: "Continue with Google" })).toBeVisible();
  await expect(codeField(page)).toHaveCount(0);
});

test("the app asks for the code when it was closed meanwhile, for ten minutes", async ({ page }) => {
  await openApp(page);
  await startSignIn(page);
  await page.reload();
  await expect(codeField(page)).toBeVisible();
  await expect(codeField(page)).toBeFocused();

  await page.evaluate(() => localStorage.setItem("flighttracker:signInStarted", String(Date.now() - 10 * 60_000)));
  await page.reload();
  await waitForMapReady(page);
  await page.locator(".profile-fab").click();
  await expect(sheet(page).getByRole("link", { name: "Continue with Google" })).toBeVisible();
  await expect(codeField(page)).toHaveCount(0);
});

test("coming back to the app asks again, and keeps what was typed", async ({ page }) => {
  await openApp(page);
  await startSignIn(page);
  await codeField(page).fill("1234");
  const read = page.waitForResponse("**/api/profile");
  await page.evaluate(() => window.dispatchEvent(new Event("pageshow")));
  await read;
  await expect(codeField(page)).toHaveValue("1234");
  await expect(codeField(page)).toBeFocused();
});

test("a sign-in that ended in the app itself needs no code", async ({ page }) => {
  const server = await openApp(page);
  await startSignIn(page);
  server.profile.signedIn = true;
  await page.evaluate(() => window.dispatchEvent(new Event("pageshow")));
  await expect(page.locator(".profile-fab")).toHaveAccessibleName("Account: signed in with Google");
  await expect(codeField(page)).toHaveCount(0);
});

test("a code that does not work says why", async ({ page }) => {
  const server = await openApp(page);
  await startSignIn(page);
  const status = sheet(page).getByRole("status");

  await codeField(page).fill("1234");
  await submit(page).click();
  await expect(status).toHaveText("The code has 8 digits.");
  expect(server.claims).toHaveLength(0);

  await codeField(page).fill("00000000");
  await submit(page).click();
  await expect(status).toHaveText("That is not the code. Check it and try again.");
  await expect(codeField(page)).toHaveValue("00000000");

  for (const [answer, text] of [
    [429, "Too many tries. Wait a minute and try again."],
    [503, "Could not sign in. Try again."],
    [410, "That code no longer works. Please sign in again."],
  ] as const) {
    server.answer = answer;
    await submit(page).click();
    await expect(status).toHaveText(text);
  }
  await expect(codeField(page)).toHaveCount(0);
  await expect(sheet(page).getByRole("link", { name: "Continue with Google" })).toBeVisible();
});

test("lists saved before anybody signed in are asked about after the code too", async ({ page }) => {
  await openApp(page, { lists: { routes: [{ origin: "ESSA", destination: "EGLL" } as never] } });
  await startSignIn(page);
  await codeField(page).fill(CODE);
  await codeField(page).press("Enter");
  await expect(sheet(page)).toContainText("Saved in this browser, but not in any account: 1 route.");
});

for (const [name, options] of [
  ["in a browser", { standalone: false }],
  ["with sign-in off", { offered: [] }],
] as const) {
  test(`${name} nothing asks for a code`, async ({ page }) => {
    await page.addInitScript(() => localStorage.setItem("flighttracker:signInStarted", String(Date.now())));
    const providers = page.waitForResponse("**/api/auth/providers");
    await openApp(page, { ...options, offered: "offered" in options ? [] : undefined });
    await providers;
    // Asserting that something did not happen: a short fixed wait is the right tool.
    await page.waitForTimeout(500);
    await expect(page.locator(".profile-code-input")).toHaveCount(0);
    if ("offered" in options) return;
    await page.locator(".profile-fab").click();
    await expect(sheet(page).getByRole("link", { name: "Continue with Google" })).toHaveAttribute("href", "/oauth2/authorization/google");
    await expect(page.locator(".profile-code-input")).toHaveCount(0);
  });
}
