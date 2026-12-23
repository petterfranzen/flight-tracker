import { expect, test, type Page } from "@playwright/test";
import { SAVED_VIEW_KEY } from "../src/map/savedView";
import { freezeClock, mockFlightApi, waitForMapReady, withMap } from "./helpers";

/**
 * The opening view uses the device's own rough position when location is
 * ALREADY allowed (map/openingView.ts coarseFix): it never prompts, and with
 * no permission, a failing or a slow fix, the opening view is what it was.
 * A saved view more than 50 km from the fix gives way to it, at the saved
 * zoom; a nearer one is kept. With no saved view the fix replaces the
 * server's IP guess.
 *
 * Every test counts the page's getCurrentPosition calls (the locate button is
 * never tapped, so any call is the opening view's), and the page's clock
 * stands still, as in initial-view.spec.ts: only the fix decides, and the
 * 1.5 s budget runs only when the test moves time on.
 */

const DESKTOP = { width: 1440, height: 900 };
const STOCKHOLM = { lat: 59.33, lon: 18.06 };
const MADRID = { latitude: 40.4168, longitude: -3.7038 };
const NEAR = { latitude: 59.6, longitude: 17.9 }; // ~31 km north of the saved Stockholm view
const MANCHESTER = { lat: 53.5, lon: -2.2 };

/** Seeds a saved view, and counts (or, `hang`, swallows) getCurrentPosition calls. */
async function prepare(page: Page, opts: { saved?: boolean; hang?: boolean } = {}): Promise<void> {
  await page.addInitScript(
    (o: { key: string; view: unknown; hang: boolean }) => {
      try {
        if (o.view) localStorage.setItem(o.key, JSON.stringify(o.view));
      } catch {
        // best-effort, like the app
      }
      const w = window as unknown as { __fixCalls: number };
      w.__fixCalls = 0;
      const original = Geolocation.prototype.getCurrentPosition;
      Geolocation.prototype.getCurrentPosition = function (this: Geolocation, ...args: Parameters<Geolocation["getCurrentPosition"]>) {
        w.__fixCalls++;
        if (o.hang) return; // a fix that never comes back
        return original.apply(this, args);
      };
    },
    { key: SAVED_VIEW_KEY, view: opts.saved === false ? null : { ...STOCKHOLM, zoom: 11, savedAt: Date.now() }, hang: !!opts.hang },
  );
}

const fixCalls = (page: Page) => page.evaluate(() => (window as unknown as { __fixCalls: number }).__fixCalls);

async function open(page: Page, geo: { lat: number; lon: number } | null = null, clusters: { lat: number; lon: number; count: number }[] = []): Promise<void> {
  await mockFlightApi(page, { clusters, geo });
  await page.setViewportSize(DESKTOP);
  await freezeClock(page);
  await page.goto("/");
}

test("location already allowed and the fix far from the saved view: opens on the fix, at the saved zoom", async ({ page, context }) => {
  await context.grantPermissions(["geolocation"]);
  await context.setGeolocation(MADRID);
  await prepare(page);
  await open(page);
  await waitForMapReady(page);
  const c = await withMap(page, (m) => m.getCenter());
  expect(c.lat).toBeCloseTo(MADRID.latitude, 1);
  expect(c.lon).toBeCloseTo(MADRID.longitude, 1);
  expect(await withMap(page, (m) => m.getZoom())).toBe(11);
  expect(await fixCalls(page)).toBe(1);
});

test("a fix within 50 km of the saved view keeps the saved view", async ({ page, context }) => {
  await context.grantPermissions(["geolocation"]);
  await context.setGeolocation(NEAR);
  await prepare(page);
  await open(page);
  await waitForMapReady(page);
  expect(await fixCalls(page)).toBe(1);
  const c = await withMap(page, (m) => m.getCenter());
  expect(c.lat).toBeCloseTo(STOCKHOLM.lat, 1);
  expect(c.lon).toBeCloseTo(STOCKHOLM.lon, 1);
  expect(await withMap(page, (m) => m.getZoom())).toBe(11);
});

test("location not allowed: no geolocation call and the saved view, as before", async ({ page, context }) => {
  await context.clearPermissions();
  await context.setGeolocation(MADRID);
  await prepare(page);
  await open(page);
  await waitForMapReady(page);
  expect(await fixCalls(page)).toBe(0);
  const c = await withMap(page, (m) => m.getCenter());
  expect(c.lat).toBeCloseTo(STOCKHOLM.lat, 1);
  expect(c.lon).toBeCloseTo(STOCKHOLM.lon, 1);
  expect(await withMap(page, (m) => m.getZoom())).toBe(11);
});

test("a fix slower than the opening view's budget leaves the saved view", async ({ page, context }) => {
  await context.grantPermissions(["geolocation"]);
  await context.setGeolocation(MADRID);
  await prepare(page, { hang: true });
  await open(page);
  // The fix was asked for, and the opening view is waiting on it.
  await expect.poll(() => fixCalls(page)).toBe(1);
  expect(await page.locator('.map-container[data-ready="true"]').count()).toBe(0);
  await page.clock.runFor(1_600); // past INITIAL_VIEW_TIMEOUT_MS
  await waitForMapReady(page);
  const c = await withMap(page, (m) => m.getCenter());
  expect(c.lat).toBeCloseTo(STOCKHOLM.lat, 1);
  expect(c.lon).toBeCloseTo(STOCKHOLM.lon, 1);
  expect(await withMap(page, (m) => m.getZoom())).toBe(11);
});

test("no saved view: the fix replaces the server's location guess", async ({ page, context }) => {
  await context.grantPermissions(["geolocation"]);
  await context.setGeolocation(MADRID);
  await prepare(page, { saved: false });
  // Traffic at both: the server's guess (Manchester) alone would open there.
  await open(page, MANCHESTER, [
    { lat: 40.4, lon: -3.7, count: 60 },
    { lat: 53.5, lon: -2.2, count: 60 },
  ]);
  await waitForMapReady(page);
  const c = await withMap(page, (m) => m.getCenter());
  expect(c.lat).toBeCloseTo(MADRID.latitude, 0);
  expect(c.lon).toBeCloseTo(MADRID.longitude, 0);
});

test("a fix of 0,0 counts as none: London, with no server location either", async ({ page, context }) => {
  await context.grantPermissions(["geolocation"]);
  await context.setGeolocation({ latitude: 0, longitude: 0 });
  await prepare(page, { saved: false });
  await open(page);
  await waitForMapReady(page);
  expect(await fixCalls(page)).toBe(1);
  const c = await withMap(page, (m) => m.getCenter());
  expect(c.lat).toBeCloseTo(51.5, 1);
  expect(c.lon).toBeCloseTo(-0.12, 1);
});
