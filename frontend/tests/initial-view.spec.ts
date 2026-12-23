import { expect, test, type Page } from "@playwright/test";
import { INITIAL_MAX_PLANES, INITIAL_MIN_PLANES, LOCAL_EMPTY_BELOW, looksDeserted, pickInitialView, planesInWindow, SUMMARY_COMPLETE_MIN } from "../src/map/initialView";
import { clampInitialZoom, OLD_SAVED_VIEW_KEY, roundView, SAVED_VIEW_KEY } from "../src/map/savedView";
import { findMarkerNear, freezeClock, LIVE_FIXTURE, mockFlightApi, setMapView, waitForMapReady, waitForPlanes, withMap } from "./helpers";

// The map opens where there is traffic, at a zoom that draws individual
// aircraft, not on a wide view of aggregated bubbles (which reads as broken).
// See map/initialView.ts. It opens around the visitor, else on London, never
// elsewhere. DEFAULT below is only the centre the pure tests look around.

const DEFAULT = { lat: 59.33, lon: 18.06 };
const DESKTOP = { width: 1440, height: 900 };
const PHONE = { width: 400, height: 800 };
const cell = (lat: number, lon: number, count: number) => ({ lat, lon, count });

test.describe("pickInitialView (pure)", () => {
  test("keeps the default centre when it already has enough planes, at zoom 8", () => {
    const v = pickInitialView([cell(59.4, 18.1, INITIAL_MIN_PLANES + 5), cell(40, -3, 500)], DEFAULT, DESKTOP)!;
    expect(v.zoom).toBe(8);
    expect(v.lat).toBe(DEFAULT.lat);
    expect(v.lon).toBe(DEFAULT.lon);
  });

  test("a crowded default window opens one level closer", () => {
    const v = pickInitialView([cell(59.4, 18.1, INITIAL_MAX_PLANES + 50)], DEFAULT, DESKTOP)!;
    expect(v.zoom).toBe(9);
    expect(v.lat).toBe(DEFAULT.lat);
  });

  test("an empty area stays where it is, at the widest local zoom, however busy the rest of the world", () => {
    const v = pickInitialView([cell(50.1, 8.6, 80), cell(51.5, -0.5, 200), cell(35, 139, 90)], DEFAULT, DESKTOP);
    expect(v).toEqual({ ...DEFAULT, zoom: 6, planes: 0 });
  });

  test("a quiet window zooms out around the default centre before leaving the area", () => {
    // 20 planes at zoom 8 (< 25), but 80 within reach one level out: stay in Stockholm at zoom 7.
    const summary = [cell(59.33, 18.06, 20), cell(59.33, 23.5, 30), cell(59.33, 12.6, 30), cell(40, -3, 900)];
    expect(planesInWindow(summary, DEFAULT, 8, DESKTOP)).toBe(20);
    const v = pickInitialView(summary, DEFAULT, DESKTOP);
    expect(v.lat).toBe(DEFAULT.lat);
    expect(v.zoom).toBe(7);
    expect(v.planes).toBe(80);
  });

  test("a sparse (not empty) area opens at the widest local zoom", () => {
    const v = pickInitialView([cell(59.4, 18.1, LOCAL_EMPTY_BELOW + 2), cell(40, -3, 900)], DEFAULT, DESKTOP);
    expect(v).toEqual({ ...DEFAULT, zoom: 6, planes: LOCAL_EMPTY_BELOW + 2 });
  });

  test("a place looks deserted only when the summary is complete and shows next to nothing there", () => {
    const atlantic = { lat: 40, lon: -40 };
    const complete = [cell(50, 8, SUMMARY_COMPLETE_MIN)];
    expect(looksDeserted(complete, atlantic, DESKTOP)).toBe(true);
    expect(looksDeserted([...complete, cell(40, -40, LOCAL_EMPTY_BELOW)], atlantic, DESKTOP)).toBe(false);
    expect(looksDeserted([cell(50, 8, SUMMARY_COMPLETE_MIN - 1)], atlantic, DESKTOP)).toBe(false);
    expect(looksDeserted([], atlantic, DESKTOP)).toBe(false);
  });

  test("the window is the viewport: a phone sees less of the same summary than a desktop", () => {
    // Three cells 2 degrees apart, 10 planes each: a desktop zoom-8 window (about 8 x 4 degrees) holds all of them, a phone's (about 2.2 x 3.5) only one.
    const summary = [cell(59.33, 16.06, 10), cell(59.33, 18.06, 10), cell(59.33, 20.06, 10)];
    expect(planesInWindow(summary, DEFAULT, 8, DESKTOP)).toBe(30);
    expect(planesInWindow(summary, DEFAULT, 8, PHONE)).toBe(10);
    expect(pickInitialView(summary, DEFAULT, DESKTOP)!.zoom).toBe(8);
    // The phone zooms out around the same centre rather than jumping elsewhere (the Stockholm-to-Orlando bug).
    const phone = pickInitialView([...summary, cell(28.4, -81.3, 900)], DEFAULT, PHONE)!;
    expect(phone.lat).toBe(DEFAULT.lat);
    expect(phone.zoom).toBe(7);
  });

  test("a saved view is rounded to 0.01 degrees and a whole zoom level", () => {
    expect(roundView(59.33492, 18.06371, 8.6)).toEqual({ lat: 59.33, lon: 18.06, zoom: 9 });
    expect(roundView(-33.86514, 151.20929, 11.2)).toEqual({ lat: -33.87, lon: 151.21, zoom: 11 });
  });

  test("a saved zoom that would draw only bubbles is lifted to INITIAL_ZOOM, a closer one kept", () => {
    expect(clampInitialZoom(5)).toBe(8);
    expect(clampInitialZoom(2)).toBe(8);
    expect(clampInitialZoom(8)).toBe(8);
    expect(clampInitialZoom(11.4)).toBe(11.4);
  });
});

const LONDON = { lat: 51.5, lon: -0.12 };

async function expectView(page: Page, centre: { lat: number; lon: number }, zoom: number) {
  const c = await withMap(page, (m) => m.getCenter());
  expect(c.lat).toBeCloseTo(centre.lat, 1);
  expect(c.lon).toBeCloseTo(centre.lon, 1);
  expect(await withMap(page, (m) => m.getZoom())).toBe(zoom);
}

async function open(page: import("@playwright/test").Page, clusters: ReturnType<typeof cell>[], geo?: { lat: number; lon: number } | null) {
  await mockFlightApi(page, { clusters, geo });
  await page.setViewportSize(DESKTOP);
  // The opening view gives the summary 1.5 s (INITIAL_VIEW_TIMEOUT_MS), then
  // keeps the default. A busy machine could miss that with mocked data, so
  // the page's clock stands still: only the data decides.
  await freezeClock(page);
  await page.goto("/");
  await waitForMapReady(page);
}

// The boot screen waves itself away on its own timers (bootScreen.ts), which
// a frozen clock holds. Its dismiss timer is only scheduled once the first
// data and the basemap are in, which can land after a single runFor on a
// busy machine, so keep running the clock until the screen is gone.
async function dismissBootScreen(page: Page) {
  await expect(async () => {
    await page.clock.runFor(1_000);
    await expect(page.locator(".boot-screen")).toHaveCount(0, { timeout: 500 });
  }).toPass({ timeout: 60_000 }); // it covers the map until then
}

async function dragMap(page: Page) {
  const box = (await page.locator(".map-container").boundingBox())!;
  const cx = box.x + box.width / 2;
  const cy = box.y + box.height / 2;
  await page.mouse.move(cx, cy);
  await page.mouse.down();
  await page.mouse.move(cx - 160, cy - 80, { steps: 8 });
  await page.mouse.up();
}

test.describe("opening view in the app", () => {
  test("sparse data after a restart opens at the visitor's location", async ({ page }) => {
    await open(page, [cell(50.1, 8.6, 90)], { lat: 53.5, lon: -2.2 });
    await expectView(page, { lat: 53.5, lon: -2.2 }, 6);
  });

  test("no location at all opens London, not the busiest place", async ({ page }) => {
    await open(page, [cell(50.1, 8.6, 90)], null);
    await expectView(page, LONDON, 6);
  });

  test("a location of 0,0 from the server counts as none", async ({ page }) => {
    await open(page, [], { lat: 0.3, lon: -0.2 });
    await expectView(page, LONDON, 6);
  });

  test("opens at the visitor's location, zoom 8, when it already has enough traffic", async ({ page }) => {
    await open(page, [cell(59.4, 18.1, 60)]);
    await expect.poll(() => withMap(page, (m) => m.getZoom()), { timeout: 10_000 }).toBe(8);
    const c = await withMap(page, (m) => m.getCenter());
    expect(c.lat).toBeCloseTo(59.33, 1);
    expect(c.lon).toBeCloseTo(18.06, 1);
  });

  const MANCHESTER = { lat: 53.5, lon: -2.2 };

  test("opens near the visitor's location instead of the default, at a zoom with traffic", async ({ page }) => {
    // Plenty of traffic around Stockholm too: without the visitor's location the default centre would win.
    await open(page, [cell(53.4, -2.3, 40), cell(53.6, -2.1, 40), cell(59.4, 18.1, 120)], MANCHESTER);
    await expect.poll(() => withMap(page, (m) => m.getCenter().lat), { timeout: 10_000 }).toBeCloseTo(53.5, 0);
    const c = await withMap(page, (m) => m.getCenter());
    expect(c.lon).toBeCloseTo(-2.2, 0);
    expect(await withMap(page, (m) => m.getZoom())).toBeGreaterThanOrEqual(6);
  });

  test("a visitor's location with no traffic data still opens there, at the default zoom", async ({ page }) => {
    await open(page, [], MANCHESTER);
    await expect.poll(() => withMap(page, (m) => m.getCenter().lat), { timeout: 10_000 }).toBeCloseTo(53.5, 0);
    expect(await withMap(page, (m) => m.getZoom())).toBe(6);
  });

  test("with no usable traffic data and no location, London is kept", async ({ page }) => {
    await open(page, [], null);
    await expectView(page, LONDON, 6);
  });

  test("a map the user has already moved is left where they put it", async ({ page }) => {
    await mockFlightApi(page, { clusters: [cell(50.1, 8.6, 90)] });
    // Hold the world summary until the test has moved the map.
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => (release = resolve));
    await page.route("**/api/flights/live/clusters*", async (route) => {
      await gate;
      await route.fulfill({ json: [cell(50.1, 8.6, 90)] }).catch(() => {});
    });
    await page.setViewportSize(DESKTOP);
    await freezeClock(page); // as in open(): the summary can't time out
    await page.goto("/");
    await page.waitForSelector(".map-container", { timeout: 10_000 }); // not ready: the summary is held
    await setMapView(page, 10, 10, 5);
    release();
    await waitForMapReady(page); // the opening view has seen the summary
    expect(await withMap(page, (m) => m.getZoom())).toBe(5);
    const c = await withMap(page, (m) => m.getCenter());
    expect(c.lat).toBeCloseTo(10, 1);
  });

  // The saved view (map/savedView.ts, section9-hq#447): the map opens where the
  // user last looked. Cloudflare's IP lookup often puts a Swedish ISP address in
  // the wrong city, which is exactly the case here — Gothenburg, not Stockholm.
  const GOTHENBURG = { lat: 57.7, lon: 11.97 };
  const STOCKHOLM = { lat: 59.33, lon: 18.06 };
  const ATLANTIC = { lat: 40, lon: -40 };
  const seedSavedView = (page: Page, view: { lat: number; lon: number; zoom: number; savedAt: number }, key: string = SAVED_VIEW_KEY) =>
    page.addInitScript(
      (v: { key: string; view: unknown }) => {
        try {
          localStorage.setItem(v.key, JSON.stringify(v.view));
        } catch {
          // best-effort, like the app
        }
      },
      { key, view },
    );

  test("opens on a saved view instead of the server's location guess", async ({ page }) => {
    await seedSavedView(page, { ...STOCKHOLM, zoom: 11, savedAt: Date.now() });
    await open(page, [cell(GOTHENBURG.lat, GOTHENBURG.lon, 60)], GOTHENBURG);
    await expect.poll(() => withMap(page, (m) => m.getZoom()), { timeout: 10_000 }).toBe(11);
    const c = await withMap(page, (m) => m.getCenter());
    expect(c.lat).toBeCloseTo(STOCKHOLM.lat, 1);
    expect(c.lon).toBeCloseTo(STOCKHOLM.lon, 1);
  });

  test("a saved zoom that would draw only bubbles opens at INITIAL_ZOOM, at the saved centre", async ({ page }) => {
    await seedSavedView(page, { ...STOCKHOLM, zoom: 5, savedAt: Date.now() });
    await open(page, [cell(GOTHENBURG.lat, GOTHENBURG.lon, 60)], GOTHENBURG);
    await expect.poll(() => withMap(page, (m) => m.getZoom()), { timeout: 10_000 }).toBe(8);
    const c = await withMap(page, (m) => m.getCenter());
    expect(c.lat).toBeCloseTo(STOCKHOLM.lat, 1);
    expect(c.lon).toBeCloseTo(STOCKHOLM.lon, 1);
  });

  test("a saved view older than 30 days is ignored, so the location guess decides again", async ({ page }) => {
    await seedSavedView(page, { ...STOCKHOLM, zoom: 11, savedAt: Date.now() - 31 * 24 * 60 * 60 * 1000 });
    await open(page, [cell(GOTHENBURG.lat, GOTHENBURG.lon, 60)], GOTHENBURG);
    await expect.poll(() => withMap(page, (m) => m.getCenter().lat), { timeout: 10_000 }).toBeCloseTo(GOTHENBURG.lat, 1);
    const c = await withMap(page, (m) => m.getCenter());
    expect(c.lon).toBeCloseTo(GOTHENBURG.lon, 1);
  });

  test("with no saved view the current behaviour is unchanged: the server's location decides", async ({ page }) => {
    await open(page, [cell(53.5, -2.2, 60)], MANCHESTER);
    await expect.poll(() => withMap(page, (m) => m.getCenter().lat), { timeout: 10_000 }).toBeCloseTo(53.5, 1);
  });

  // The airport list is a chunk of its own that the opening view never waits
  // for, so hold the world summary until the page has it.
  async function openWithAirports(page: Page, clusters: ReturnType<typeof cell>[], geo: { lat: number; lon: number }) {
    await mockFlightApi(page, { clusters, geo });
    await page.route("**/api/flights/live/clusters*", async (route) => {
      await page.evaluate((path: string) => import(path), "/src/worldMapData.ts");
      await route.fulfill({ json: clusters });
    });
    await page.setViewportSize(DESKTOP);
    await freezeClock(page);
    await page.goto("/");
    await waitForMapReady(page);
  }

  test("a saved view out at sea is ignored, even with traffic there", async ({ page }) => {
    await seedSavedView(page, { ...ATLANTIC, zoom: 9, savedAt: Date.now() });
    await openWithAirports(page, [cell(ATLANTIC.lat, ATLANTIC.lon, 14), cell(53.5, -2.2, 60)], MANCHESTER);
    await expectView(page, MANCHESTER, 8);
  });

  test("a saved view with an airport but no traffic is ignored when the world summary is complete", async ({ page }) => {
    await seedSavedView(page, { ...STOCKHOLM, zoom: 9, savedAt: Date.now() });
    await open(page, [cell(53.5, -2.2, SUMMARY_COMPLETE_MIN)], MANCHESTER);
    await expectView(page, MANCHESTER, 9); // zoom 9: that many planes is crowded
  });

  test("a quiet saved view is kept while the world summary is thin", async ({ page }) => {
    await seedSavedView(page, { ...STOCKHOLM, zoom: 9, savedAt: Date.now() });
    await openWithAirports(page, [cell(53.5, -2.2, 60)], MANCHESTER);
    await expectView(page, STOCKHOLM, 9);
  });

  test("a view out at sea, moved to by hand, is not saved", async ({ page }) => {
    await mockFlightApi(page);
    await page.setViewportSize(DESKTOP);
    await page.goto("/");
    await waitForMapReady(page);
    await expect(page.locator(".boot-screen")).toHaveCount(0, { timeout: 45_000 });
    await setMapView(page, ATLANTIC.lat, ATLANTIC.lon, 8);
    await dragMap(page);
    await expect.poll(() => withMap(page, (m) => m.isMoving()), { timeout: 15_000 }).toBe(false);
    await page.waitForTimeout(2_000); // past the save debounce: nothing may appear
    expect(await page.evaluate((key: string) => localStorage.getItem(key), SAVED_VIEW_KEY)).toBeNull();
  });

  test("a view saved under the old key is forgotten and the key removed", async ({ page }) => {
    await seedSavedView(page, { ...ATLANTIC, zoom: 9, savedAt: Date.now() }, OLD_SAVED_VIEW_KEY);
    await open(page, [], MANCHESTER);
    await expectView(page, MANCHESTER, 6);
    expect(await page.evaluate((key: string) => localStorage.getItem(key), OLD_SAVED_VIEW_KEY)).toBeNull();
  });

  test("a view moved to while an aircraft is selected is not saved", async ({ page }) => {
    await mockFlightApi(page);
    await page.setViewportSize(DESKTOP);
    await page.goto("/");
    await waitForMapReady(page);
    await expect(page.locator(".boot-screen")).toHaveCount(0, { timeout: 45_000 });
    const target = LIVE_FIXTURE.find((p) => p.icao24 === "4aad15")!;
    await setMapView(page, target.latitude, target.longitude, 11);
    await waitForPlanes(page);
    await (await findMarkerNear(page, target.latitude, target.longitude)).click();
    await expect(page.locator(".details-panel")).toBeVisible();
    const settled = () => expect.poll(() => withMap(page, (m) => m.isMoving()), { timeout: 15_000 }).toBe(false);
    await settled();
    const before = await withMap(page, (m) => m.getCenter());
    await dragMap(page);
    await settled();
    expect((await withMap(page, (m) => m.getCenter())).lon).not.toBeCloseTo(before.lon, 3); // the drag did move the map
    await page.waitForTimeout(2_000); // past the save debounce: nothing may appear
    expect(await page.evaluate((key: string) => localStorage.getItem(key), SAVED_VIEW_KEY)).toBeNull();
  });

  test("a view the user settles on is saved, rounded, for the next visit", async ({ page }) => {
    await mockFlightApi(page);
    await page.setViewportSize(DESKTOP);
    await freezeClock(page);
    await page.goto("/");
    await waitForMapReady(page);
    await dismissBootScreen(page);
    await dragMap(page);
    const readSaved = () => page.evaluate((key: string) => localStorage.getItem(key), SAVED_VIEW_KEY);
    // A drag carries inertia: MapLibre can still be panning when the gesture
    // ends, so the moveend that arms the save debounce can land after a single
    // runFor — and a timer scheduled on the frozen clock then never fires.
    // Step the clock inside the retry until the save appears.
    await expect(async () => {
      await page.clock.runFor(500);
      expect(await readSaved()).not.toBeNull();
    }).toPass({ timeout: 15_000 });
    // Read the centre only once it has stopped changing: two reads a step apart
    // that agree mean the drag's inertia is over and the settled view is what
    // was saved. Anything still moving reads a centre the save cannot match.
    const centre = () => withMap(page, (m) => m.getCenter());
    let c = await centre();
    await expect(async () => {
      await page.clock.runFor(500);
      const next = await centre();
      const settled = Math.abs(next.lat - c.lat) < 1e-9 && Math.abs(next.lon - c.lon) < 1e-9;
      c = next;
      expect(settled).toBe(true);
    }).toPass({ timeout: 15_000 });
    const saved = JSON.parse((await readSaved()) ?? "null");
    expect(saved.lat).toBeCloseTo(c.lat, 2);
    expect(saved.lon).toBeCloseTo(c.lon, 2);
    expect(Number.isInteger(saved.zoom)).toBe(true);
    expect(Number.isFinite(saved.savedAt)).toBe(true);
  });

  test("a programmatic view (a jump, not a user move) is not saved", async ({ page }) => {
    await mockFlightApi(page);
    await page.setViewportSize(DESKTOP);
    await freezeClock(page);
    await page.goto("/");
    await waitForMapReady(page);
    await setMapView(page, 10, 10, 8); // the app's own move, not a gesture
    await page.clock.runFor(1_200);
    expect(await page.evaluate((key: string) => localStorage.getItem(key), SAVED_VIEW_KEY)).toBeNull();
  });
});
