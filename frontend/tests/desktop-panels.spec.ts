import { expect, test, type Page } from "@playwright/test";
import { findMarkerNear, LIVE_FIXTURE, mockFlightApi, setMapView, waitForMapReady, waitForPlanes, withMap } from "./helpers";

// Desktop: the column's cards are the controls. There is no icon row over the
// scale bar, and Favourites and the Legend stay open until their own header
// closes them. Phones keep closing a panel on an outside tap or Escape.

const DESKTOPS = [
  { name: "1280x800, mouse", viewport: { width: 1280, height: 800 }, hasTouch: false },
  { name: "1700x1270, mouse", viewport: { width: 1700, height: 1270 }, hasTouch: false },
  { name: "1280x800, touch-capable", viewport: { width: 1280, height: 800 }, hasTouch: true },
];
const PHONES = [
  { width: 390, height: 844 },
  { width: 844, height: 390 },
];

async function boot(page: Page): Promise<void> {
  await mockFlightApi(page);
  await page.goto("/");
  await waitForMapReady(page, 60_000);
  await expect(page.locator(".boot-screen")).toHaveCount(0, { timeout: 45_000 });
}

const isOpen = /control-panel--open/;

for (const d of DESKTOPS) {
  test.describe(`desktop panels, ${d.name}`, () => {
    test.use({ viewport: d.viewport, hasTouch: d.hasTouch });

    test("no icon row over the scale bar", async ({ page }) => {
      await boot(page);
      await expect(page.locator(".dock-wrap")).toHaveCount(0);
      await expect(page.locator(".scale-bar")).toBeVisible();
    });

    test("Favorites and Legend stay open beside the map until their own header closes them", async ({ page }) => {
      await boot(page);
      const favorites = page.locator(".favorites-panel-body");
      const legend = page.locator(".map-legend-body");
      await page.locator(".favorites-panel-toggle").click();
      await expect(favorites).toHaveClass(isOpen);
      await page.locator(".map-legend-toggle").click();
      await expect(legend).toHaveClass(isOpen);
      await expect(favorites).toHaveClass(isOpen);

      // Another card, then the map: a click, a drag, a tap, and a plane.
      await page.locator(".flight-search-input").first().click();
      const { width, height } = d.viewport;
      await page.mouse.click(width * 0.75, height * 0.75);
      const before = await withMap(page, (m) => m.getCenter());
      await page.mouse.move(width * 0.7, height * 0.6);
      await page.mouse.down();
      await page.mouse.move(width * 0.55, height * 0.6, { steps: 8 });
      await page.mouse.up();
      await expect.poll(async () => (await withMap(page, (m) => m.getCenter())).lon).not.toBeCloseTo(before.lon, 2);
      if (d.hasTouch) await page.touchscreen.tap(width * 0.75, height * 0.75);
      const plane = LIVE_FIXTURE.find((p) => p.icao24 === "4aad15")!;
      await setMapView(page, plane.latitude, plane.longitude, 11);
      await waitForPlanes(page);
      await (await findMarkerNear(page, plane.latitude, plane.longitude)).click();
      await expect(page.locator(".details-panel")).toBeVisible();
      await expect(favorites).toHaveClass(isOpen);
      await expect(legend).toHaveClass(isOpen);

      // Escape leaves the cards alone: they are not dialogs here.
      await page.keyboard.press("Escape");
      await expect(favorites).toHaveClass(isOpen);
      await expect(legend).toHaveClass(isOpen);

      await page.locator(".favorites-panel-toggle").click();
      await expect(favorites).not.toHaveClass(isOpen);
      await expect(legend).toHaveClass(isOpen);
      await page.locator(".map-legend-toggle").click();
      await expect(legend).not.toHaveClass(isOpen);
    });
  });
}

test("both cards open with a long favourites list still end above the scale bar", async ({ page }) => {
  await page.addInitScript(() => {
    const aircraft = Array.from({ length: 12 }, (_, i) => ({ icao24: `abc${100 + i}`, callsign: `SAS${100 + i}`, registration: null }));
    try {
      localStorage.setItem("flighttracker:favoriteAircraft", JSON.stringify(aircraft));
    } catch {
      // best-effort, like the app
    }
  });
  await page.setViewportSize({ width: 1280, height: 800 });
  await boot(page);
  await page.locator(".favorites-panel-toggle").click();
  await page.locator(".map-legend-toggle").click();
  await expect(page.locator(".favorites-panel-item")).toHaveCount(12);
  await expect(async () => {
    const scale = (await page.locator(".scale-bar").boundingBox())!;
    const last = (await page.locator(".left-overlay-stack > *:visible").last().boundingBox())!;
    expect(last.y + last.height).toBeLessThanOrEqual(scale.y);
  }).toPass();
});

for (const viewport of PHONES) {
  test.describe(`phone panels ${viewport.width}x${viewport.height}`, () => {
    test.use({ viewport, hasTouch: true, isMobile: true });

    test("no icon row, and a panel still closes on an outside tap and on Escape", async ({ page }) => {
      await boot(page);
      await expect(page.locator(".dock-wrap")).toHaveCount(0);
      for (const [button, panel] of [
        [".favorites-panel-fab", ".favorites-panel-body"],
        [".map-legend-fab", ".map-legend-body"],
      ]) {
        await page.locator(button).tap();
        await expect(page.locator(panel)).toHaveClass(isOpen);
        await page.touchscreen.tap(viewport.width - 24, viewport.height - 80);
        await expect(page.locator(panel)).not.toHaveClass(isOpen);
        await page.locator(button).tap();
        await expect(page.locator(panel)).toHaveClass(isOpen);
        await page.keyboard.press("Escape");
        await expect(page.locator(panel)).not.toHaveClass(isOpen);
      }
    });
  });
}
