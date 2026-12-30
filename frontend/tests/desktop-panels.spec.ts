import { expect, test, type Page } from "@playwright/test";
import { findMarkerNear, LIVE_FIXTURE, mockFlightApi, mockSignIn, seedWatched, setMapView, waitForMapReady, waitForPlanes, withMap } from "./helpers";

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
  await mockSignIn(page);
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

async function seedFavorites(page: Page, count: number): Promise<void> {
  await mockSignIn(page, { aircraft: Array.from({ length: count }, (_, i) => ({ icao24: `abc${100 + i}`, callsign: `SAS${100 + i}`, registration: null })) });
}

/** What is wrong with the column: cards over each other or over the scale bar, headers that a click would miss. */
function columnFaults(page: Page): Promise<string[]> {
  return page.evaluate(() => {
    const faults: string[] = [];
    const cards = [".app-header", ".profile-menu--open", ".flight-search-panel", ".favorites-panel-toggle", ".favorites-panel-content", ".map-legend-toggle", ".map-legend-list", ".map-locate-button", ".scale-bar"];
    let above: { name: string; bottom: number } | null = null;
    for (const name of cards) {
      const el = document.querySelector(name);
      if (!el) continue;
      // In a low window the search card steps aside for the open account menu.
      if (name === ".flight-search-panel" && innerHeight < 860 && document.querySelector(".profile-menu--open")) continue;
      const box = el.getBoundingClientRect();
      if (box.height < 30) faults.push(`${name} is ${box.height}px high`);
      if (above && box.top < above.bottom - 0.5) faults.push(`${name} overlaps ${above.name} by ${above.bottom - box.top}px`);
      above = { name, bottom: box.bottom };
      if (!name.endsWith("-toggle")) continue;
      // While the account menu asks before losing something, it alone takes presses: also those on the other cards.
      const target = document.querySelector(".profile-menu--confirm") ?? el;
      for (const at of [0.2, 0.5, 0.8]) {
        const hit = document.elementFromPoint(box.left + box.width / 2, box.top + box.height * at);
        if (!hit || !target.contains(hit)) faults.push(`a press on ${name} at ${at} misses ${target.className}`);
      }
    }
    return faults;
  });
}

const WINDOWS = [
  { width: 769, height: 501 },
  { width: 1024, height: 540 },
  { width: 1024, height: 600 },
  { width: 1024, height: 700 },
  { width: 1366, height: 657 },
  { width: 1280, height: 800 },
  { width: 1700, height: 1270 },
];

for (const viewport of WINDOWS) {
  for (const count of [0, 30]) {
    test(`both cards open at ${viewport.width}x${viewport.height} with ${count} favourites: nothing overlaps and both headers close them`, async ({ page }) => {
      await seedFavorites(page, count);
      // A long watched list too, so the search card has something to give up.
      if (count) await seedWatched(page, Array.from({ length: 12 }, (_, i) => ({ flightNumber: `SK${500 + i}`, date: "2026-11-07", airport: "ARN", label: "ARN → LHR" })));
      await page.setViewportSize(viewport);
      await boot(page);
      await page.locator(".favorites-panel-toggle").click();
      await page.locator(".map-legend-toggle").click();
      await expect(page.locator(".favorites-panel-item")).toHaveCount(count);
      await expect.poll(() => columnFaults(page)).toEqual([]);
      await page.locator(".favorites-panel-toggle").click();
      await expect(page.locator(".favorites-panel-body")).not.toHaveClass(isOpen);
      await expect.poll(() => columnFaults(page)).toEqual([]);
      await page.locator(".map-legend-toggle").click();
      await expect(page.locator(".map-legend-body")).not.toHaveClass(isOpen);
    });
  }
}

for (const viewport of WINDOWS) {
  test(`the account menu open at ${viewport.width}x${viewport.height}: nothing overlaps and its last button can be reached`, async ({ page }) => {
    await seedFavorites(page, 3);
    await page.setViewportSize(viewport);
    await boot(page);
    await page.locator(".profile-header-button").click();
    await expect(page.locator(".profile-menu--open")).toBeVisible();
    await expect.poll(() => columnFaults(page)).toEqual([]);
    await page.locator(".profile-menu-item--danger").click();
    await expect(page.locator("#profile-confirm-text")).toBeVisible();
    await expect.poll(() => columnFaults(page)).toEqual([]);
    await page.locator(".profile-menu-item", { hasText: "Cancel" }).click();
    await expect.poll(() => columnFaults(page)).toEqual([]);
    await page.locator(".profile-menu-close").click();
    await expect(page.locator(".flight-search-panel")).toBeVisible();
    await expect.poll(() => columnFaults(page)).toEqual([]);
    await page.locator(".profile-header-button").click();
    await page.locator(".favorites-panel-toggle").click();
    await page.locator(".map-legend-toggle").click();
    await expect.poll(() => columnFaults(page)).toEqual([]);
  });
}

test("1280x800 with the legend open: the flight number suggestions leave the whole search form in view", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await boot(page);
  await page.route("**/api/flights/search*", (route) =>
    route.fulfill({ json: Array.from({ length: 6 }, (_, i) => ({ ...LIVE_FIXTURE[0], icao24: `4aad1${i}`, callsign: `SAS10${i}`, operator: "SAS", model: "Airbus A320 251N", registration: `SE-RO${i}` })) }),
  );
  await page.locator(".map-legend-toggle").click();
  await page.locator(".flight-search-input").first().fill("SAS");
  await expect(page.locator("#flight-suggestions [role=option]")).toHaveCount(5);
  const search = page.locator(".flight-search-panel");
  await expect.poll(() => search.evaluate((el) => el.scrollHeight - el.clientHeight)).toBeLessThanOrEqual(1);
  await expect.poll(() => columnFaults(page)).toEqual([]);

  // The list gone, the legend has its room back.
  await page.keyboard.press("Escape");
  const legend = page.locator(".map-legend-list");
  await expect.poll(() => legend.evaluate((el) => el.scrollHeight - el.clientHeight)).toBeLessThanOrEqual(1);
});

test("1280x800 with the legend open: airport results get shorter, the search card isn't clipped", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await boot(page);
  const route = { originAirport: "ESSA", originAirportIata: "ARN", originAirportName: "Stockholm Arlanda Airport", destinationAirport: "LFPG", destinationAirportIata: "CDG", destinationAirportName: "Charles de Gaulle International Airport" };
  await page.route("**/api/flights/search*", (r) =>
    r.fulfill({ json: Array.from({ length: 8 }, (_, i) => ({ ...LIVE_FIXTURE[0], ...route, icao24: `4aad1${i}`, callsign: `SAS10${i}` })) }),
  );
  await page.locator(".map-legend-toggle").click();
  await page.locator(".flight-search-airport-input").fill("Arlanda");
  await expect(page.locator("#flight-search-route-listbox [role=option]")).toHaveCount(8);
  const search = page.locator(".flight-search-panel");
  await expect.poll(() => search.evaluate((el) => el.scrollHeight - el.clientHeight)).toBeLessThanOrEqual(1);
  // Still room for more than two rows.
  expect(await page.locator("#flight-search-route-listbox").evaluate((el) => el.clientHeight)).toBeGreaterThan(150);
  await expect.poll(() => columnFaults(page)).toEqual([]);
});

const TABLET_PORTRAIT = { width: 744, height: 1133 };
const TABLET_LANDSCAPE = { width: 1133, height: 744 };

test.describe("turning a tablet with panels open", () => {
  test.use({ hasTouch: true });

  test("portrait to landscape: the dialog becomes a plain card", async ({ page }) => {
    await page.setViewportSize(TABLET_PORTRAIT);
    await boot(page);
    const favorites = page.locator(".favorites-panel-body");
    await page.locator(".favorites-panel-fab").tap();
    await expect(favorites).toHaveAttribute("aria-modal", "true");
    await page.setViewportSize(TABLET_LANDSCAPE);
    await expect(favorites).not.toHaveAttribute("aria-modal", "true");
    await expect(favorites).not.toHaveAttribute("role", "dialog");
    await expect(favorites).toHaveClass(isOpen);
    // Tab is free again, and the header closes it.
    await page.locator(".flight-search-input").first().focus();
    await page.keyboard.press("Tab");
    expect(await favorites.evaluate((el) => el.contains(document.activeElement))).toBe(false);
    await page.locator(".favorites-panel-toggle").click();
    await expect(favorites).not.toHaveClass(isOpen);
  });

  test("landscape to portrait: one panel left, a dialog that an outside tap closes", async ({ page }) => {
    await page.setViewportSize(TABLET_LANDSCAPE);
    await boot(page);
    await page.locator(".favorites-panel-toggle").click();
    await page.locator(".map-legend-toggle").click();
    await page.setViewportSize(TABLET_PORTRAIT);
    const legend = page.locator(".map-legend-body");
    await expect(legend).toHaveAttribute("aria-modal", "true");
    await expect(page.locator(".control-panel--open")).toHaveCount(1);
    await page.touchscreen.tap(TABLET_PORTRAIT.width - 24, TABLET_PORTRAIT.height - 80);
    await expect(page.locator(".control-panel--open")).toHaveCount(0);
    await expect(page.locator('[aria-modal="true"]')).toHaveCount(0);
    // And back: nothing of the dialog is left behind.
    await page.setViewportSize(TABLET_LANDSCAPE);
    await expect(page.locator('[aria-modal="true"]')).toHaveCount(0);
  });
});

for (const viewport of PHONES) {
  test.describe(`phone panels ${viewport.width}x${viewport.height}`, () => {
    test.use({ viewport, hasTouch: true, isMobile: true });

    test("a panel still closes on an outside tap and on Escape", async ({ page }) => {
      await boot(page);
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
