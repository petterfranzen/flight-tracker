import { expect, test, type Page } from "@playwright/test";
import { mockFlightApi, mockSignIn, waitForMapReady, type MockProfile } from "./helpers";
import { PREVIEW_URL } from "./ports";

// A sign-in started in the iOS home-screen app that ended in Safari: the plain
// page Safari shows (sign-in-elsewhere.html), and what the app says on return
// (src/ui/profileMenu.ts).

const TIP = "You are not signed in yet. If Safari opened, try again here and stay in the window that opens.";

const sheet = (page: Page) => page.locator("#profile-menu");
const status = (page: Page) => sheet(page).locator(".profile-menu-status");
const link = (page: Page, name: string) => sheet(page).getByRole("link", { name, exact: true });

/** The app at a phone's size, signed out. */
async function openApp(page: Page, { standalone = true, path = "/" } = {}): Promise<MockProfile> {
  await page.setViewportSize({ width: 390, height: 844 });
  if (standalone) await page.addInitScript(() => Object.defineProperty(navigator, "standalone", { value: true }));
  await mockFlightApi(page);
  const profile = await mockSignIn(page, {}, false);
  // The provider's page opens over the app, which stays as it is.
  await page.route("**/oauth2/authorization/**", (route) => route.fulfill({ status: 204 }));
  await page.goto(path);
  await waitForMapReady(page);
  return profile;
}

async function startSignIn(page: Page, name = "Continue with GitHub"): Promise<void> {
  const started = page.waitForRequest("**/oauth2/authorization/github");
  await link(page, name).click();
  await started;
}

/** The provider's page closes and the app is in front again. */
async function comeBack(page: Page): Promise<void> {
  const read = page.waitForResponse("**/api/profile");
  await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
  await read;
}

/** In front again with no started sign-in to ask about. */
async function comeBackQuietly(page: Page): Promise<void> {
  await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
  // Asserting that something did not happen: a short fixed wait is the right tool.
  await page.waitForTimeout(500);
}

test("back in the app signed out, the menu says so once and offers to try again", async ({ page }) => {
  const profile = await openApp(page);
  await page.locator(".profile-fab").click();
  await startSignIn(page);
  await expect(status(page)).toHaveText("");

  await comeBack(page);
  await expect(status(page)).toHaveText(TIP);
  await expect(link(page, "Try again with GitHub")).toHaveAttribute("href", "/oauth2/authorization/github");
  await expect(link(page, "Continue with Google")).toBeVisible();

  // Said once: closed and opened again, the menu is as always.
  await page.keyboard.press("Escape");
  await page.locator(".profile-fab").click();
  await expect(status(page)).toHaveText("");
  await expect(link(page, "Continue with GitHub")).toBeVisible();

  // The next try works.
  await startSignIn(page);
  profile.signedIn = true;
  await comeBack(page);
  await expect(page.locator(".profile-fab")).toHaveAccessibleName(/^Account: signed in with/);
  await expect(status(page)).toHaveText("");
});

test("the app loaded again after such a sign-in opens the menu to say so", async ({ page }) => {
  await openApp(page);
  await page.locator(".profile-fab").click();
  await startSignIn(page);
  await page.reload();
  await waitForMapReady(page);
  await expect(status(page)).toHaveText(TIP);
  await expect(link(page, "Try again with GitHub")).toBeVisible();

  const read = page.waitForResponse("**/api/profile");
  await page.reload();
  await read;
  await waitForMapReady(page);
  // Asserting that something did not happen: a short fixed wait is the right tool.
  await page.waitForTimeout(500);
  await expect(sheet(page)).toBeHidden();
});

test("while the server does not answer nothing is claimed, and it is said once it does", async ({ page }) => {
  const profile = await openApp(page);
  await page.locator(".profile-fab").click();
  await startSignIn(page);
  profile.down = true;
  await comeBack(page);
  await expect(page.locator(".profile-fab")).toHaveAccessibleName("Account: could not be loaded");
  await expect(status(page)).toHaveText("");
  profile.down = false;
  await comeBack(page);
  await expect(status(page)).toHaveText(TIP);
});

test("a sign-in the server sent back as failed keeps its own words", async ({ page }) => {
  await openApp(page);
  await page.locator(".profile-fab").click();
  await startSignIn(page);
  await page.goto("/?error");
  await waitForMapReady(page);
  await expect(status(page)).toHaveText("Sign-in did not finish. Please try again.");
  await comeBackQuietly(page);
  await expect(status(page)).toHaveText("Sign-in did not finish. Please try again.");
});

test("a sign-in started long ago is not mentioned", async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem("flighttracker:signInStarted", `${Date.now() - 11 * 60_000} github`));
  const read = page.waitForResponse("**/api/profile");
  await openApp(page);
  await read;
  // Asserting that something did not happen: a short fixed wait is the right tool.
  await page.waitForTimeout(500);
  await expect(sheet(page)).toBeHidden();
});

test("in a browser nothing is remembered or said", async ({ page }) => {
  await openApp(page, { standalone: false });
  await page.locator(".profile-fab").click();
  await startSignIn(page);
  expect(await page.evaluate(() => localStorage.getItem("flighttracker:signInStarted"))).toBeNull();
  await comeBackQuietly(page);
  await expect(status(page)).toHaveText("");
  await expect(link(page, "Continue with GitHub")).toBeVisible();
});

test("the page for the other browser needs no JavaScript and says what to do", async ({ browser }) => {
  const context = await browser.newContext({ javaScriptEnabled: false, viewport: { width: 390, height: 844 } });
  const page = await context.newPage();
  await page.goto(`${PREVIEW_URL}/sign-in-elsewhere`);
  await expect(page.getByRole("heading", { level: 1, name: "Not signed in here" })).toBeVisible();
  await expect(page.getByText("go back to where you started and try again")).toBeVisible();
  await context.close();
});
