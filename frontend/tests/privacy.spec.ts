import { expect, test } from "@playwright/test";
import { mockFlightApi, waitForMapReady } from "./helpers";
import { PREVIEW_URL } from "./ports";

// The privacy page (privacy.html, served at /privacy) and its link in the
// legend. The link in the sign-in menu is in profile-menu.spec.ts.

const VIEWPORTS = [
  { width: 1280, height: 800 },
  { width: 390, height: 844 },
];

for (const viewport of VIEWPORTS) {
  test.describe(`${viewport.width}x${viewport.height}`, () => {
    test.use({ viewport });

    test("the legend links to the privacy page, which leads back to the map", async ({ page }) => {
      await mockFlightApi(page);
      await page.goto("/");
      await waitForMapReady(page);

      await page.getByRole("button", { name: "Legend" }).click();
      await page.getByRole("link", { name: "Privacy" }).click();
      await expect(page).toHaveURL(/\/privacy$/);
      await expect(page.getByRole("heading", { level: 1, name: "Privacy" })).toBeVisible();

      await page.getByRole("link", { name: "Back to the map" }).click();
      await waitForMapReady(page);
    });

    test("the page scrolls to its end and never sideways", async ({ page }) => {
      await page.goto("/privacy");
      const contact = page.getByRole("link", { name: "privacy@marblehouse.tech" });
      await expect(contact).toHaveAttribute("href", "mailto:privacy@marblehouse.tech");
      await page.mouse.move(viewport.width / 2, viewport.height / 2);
      await page.mouse.wheel(0, 20_000);
      await expect(contact).toBeInViewport();
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(viewport.width);
    });
  });
}

test("the built page needs no JavaScript and loads nothing from elsewhere", async ({ browser }) => {
  const context = await browser.newContext({ javaScriptEnabled: false });
  const page = await context.newPage();
  const hosts = new Set<string>();
  page.on("request", (r) => hosts.add(new URL(r.url()).origin));
  await page.goto(`${PREVIEW_URL}/privacy`);
  await expect(page.getByRole("heading", { level: 1, name: "Privacy" })).toBeVisible();
  await expect(page.getByText("There is no advertising, no analytics and no tracking")).toBeVisible();
  expect([...hosts]).toEqual([new URL(PREVIEW_URL).origin]);
  await context.close();
});
