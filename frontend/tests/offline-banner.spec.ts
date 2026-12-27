import { test, expect, type Page } from "@playwright/test";
import { mockFlightApi, settledBox, waitForMapReady, withMap } from "./helpers";

/**
 * What the app says and does while it can't reach its server
 * (src/api/reachability.ts, src/ui/offlineBanner.ts). Opening without a
 * network is offline-shell.spec.ts.
 */

const banner = (page: Page) => page.locator(".offline-banner");

/** Fails every request to the API, until undone. */
async function cutServer(page: Page): Promise<() => Promise<void>> {
  await page.route("**/api/**", (route) => route.abort("connectionrefused"));
  return () => page.unroute("**/api/**");
}

async function search(page: Page): Promise<void> {
  const input = page.getByRole("textbox", { name: "Flight number" });
  await input.fill("SK143");
  await input.press("Enter");
}

test.beforeEach(async ({ page }) => {
  await mockFlightApi(page);
  await page.route("**/api/health", (route) => route.fulfill({ json: { status: "UP" } }));
});

test("losing the network shows the banner at once, and its return takes it away", async ({ page, context }) => {
  await page.goto("/");
  await waitForMapReady(page);
  await expect(banner(page)).toBeHidden();

  await context.setOffline(true);
  await expect(banner(page)).toContainText("You're offline");
  await context.setOffline(false);
  await expect(banner(page)).toBeHidden();
});

test("a server that stops answering shows the banner; once it answers, the map catches up", async ({ page }) => {
  await page.goto("/");
  await waitForMapReady(page);

  const restore = await cutServer(page);
  await search(page);
  await expect(banner(page)).toContainText("Can't reach the flight server", { timeout: 15_000 });

  const caughtUp = page.waitForResponse((r) => /\/api\/flights\/live\/(count|overview)/.test(r.url()) && r.ok(), { timeout: 25_000 });
  await restore();
  await caughtUp;
  await expect(banner(page)).toBeHidden();
});

test("one lost request is no outage", async ({ page }) => {
  await page.goto("/");
  await waitForMapReady(page);
  await page.route("**/api/flights/search*", (route) => route.abort("connectionreset"));
  const checked = page.waitForResponse("**/api/health");
  await search(page);
  await checked;
  await page.waitForTimeout(500);
  await expect(banner(page)).toBeHidden();
});

test("a search that can't get through says so in plain words", async ({ page }) => {
  await page.goto("/");
  await waitForMapReady(page);
  await cutServer(page);
  await search(page);
  await expect(page.getByText("Can't reach the flight server. Check your connection and try again.")).toBeVisible();
  await expect(page.getByText("Failed to fetch")).toHaveCount(0);
});

test("map tiles that failed while offline are fetched again afterwards", async ({ page, context }) => {
  let failing = false;
  const served: string[] = [];
  await page.route(/tiles\.openfreemap\.org\/t\//, (route) => {
    if (failing) return route.abort("internetdisconnected");
    served.push(route.request().url());
    return route.fulfill({ body: Buffer.alloc(0), contentType: "application/x-protobuf" });
  });
  await page.goto("/");
  await waitForMapReady(page);

  failing = true;
  await context.setOffline(true);
  await expect(banner(page)).toBeVisible();
  const lost = page.waitForEvent("requestfailed", (r) => /openfreemap\.org\/t\//.test(r.url()));
  await withMap(page, (map) => map.setZoom(map.getZoom() + 2));
  const lostTile = (await lost).url();
  expect(served.filter((tile) => tile === lostTile)).toEqual([]);

  failing = false;
  await context.setOffline(false);
  await expect.poll(() => served, { message: "the lost tile is asked for again" }).toContain(lostTile);
});

test("on a phone the banner covers no control", async ({ page, context }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/");
  await waitForMapReady(page);
  await context.setOffline(true);
  const box = await settledBox(banner(page));
  expect(box.x + box.width).toBeLessThanOrEqual(390);
  for (const control of await page.locator("button:visible, .tracked-chip").all()) {
    const other = await control.boundingBox();
    if (!other) continue;
    const apart = other.x + other.width <= box.x || box.x + box.width <= other.x || other.y + other.height <= box.y || box.y + box.height <= other.y;
    expect(apart, `the banner covers ${await control.evaluate((el) => el.outerHTML.slice(0, 80))}`).toBe(true);
  }
});
