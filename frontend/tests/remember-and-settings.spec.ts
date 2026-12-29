import { expect, test, type Page } from "@playwright/test";
import { SAVED_VIEW_KEY } from "../src/map/savedView";
import { clickLocate, freezeClock, LIVE_FIXTURE, mapCentre, mockFlightApi, searchFlight, setMapView, waitForMapReady, withMap } from "./helpers";

/**
 * What the app remembers on the device: the flight last open (offered, never
 * opened by itself), the units, and the map view, which is never one around
 * the visitor's own location. And the flight-number suggestions.
 */

const LAST_FLIGHT_KEY = "flighttracker:lastFlight";
const UNITS_KEY = "flighttracker:units";
const PLANE = LIVE_FIXTURE.find((p) => p.icao24 === "4aad15")!;
const CALLSIGN = PLANE.callsign!.trim();
const SIZES = [
  { name: "phone", viewport: { width: 390, height: 844 } },
  { name: "desktop", viewport: { width: 1280, height: 800 } },
];

const stored = (page: Page, key: string) => page.evaluate((k) => localStorage.getItem(k), key);
const banner = (page: Page) => page.locator(".flight-resume");
const flightField = (page: Page) => page.getByRole("textbox", { name: "Flight number" });
const suggestions = (page: Page) => page.locator("#flight-suggestions [role=option]");

/** The plane with a report from now (the fixture's are months old), the same from every endpoint. */
async function mockPlaneNow(page: Page, change: Record<string, unknown> = {}): Promise<void> {
  const plane = () => ({ ...PLANE, observedAt: new Date().toISOString(), ...change });
  await page.route("**/api/flights/*/live*", (route) => route.fulfill({ json: plane() }));
  await page.route(/\/api\/flights\/live(\?|$)/, (route) => route.fulfill({ json: LIVE_FIXTURE.map((p) => (p.icao24 === PLANE.icao24 ? plane() : p)) }));
}

async function seedLastFlight(page: Page, change: Record<string, unknown> = {}): Promise<void> {
  const flight = { icao24: PLANE.icao24, callsign: CALLSIGN, savedAt: Date.now(), ...change };
  await page.addInitScript(([k, v]) => {
    // Once: a reload must see what the app itself left there.
    if (sessionStorage.getItem("seeded")) return;
    sessionStorage.setItem("seeded", "1");
    localStorage.setItem(k, v);
  }, [LAST_FLIGHT_KEY, JSON.stringify(flight)]);
}

async function openSearch(page: Page): Promise<void> {
  if (!(await flightField(page).isVisible())) await page.locator(".flight-search-fab").click();
  await expect(flightField(page)).toBeVisible();
}

for (const { name, viewport } of SIZES) {
  test.describe(name, () => {
    test.use({ viewport });

    test("a flight open at the last visit is offered after a reload, and Resume opens it", async ({ page }) => {
      await mockFlightApi(page);
      await mockPlaneNow(page);
      await page.goto("/");
      await waitForMapReady(page);
      await openSearch(page);
      await (await searchFlight(page, CALLSIGN)).getByRole("button", { name: /^Go to/ }).click();
      await expect(page.locator(".details-panel")).toBeVisible();
      await expect.poll(async () => JSON.parse((await stored(page, LAST_FLIGHT_KEY)) ?? "{}").callsign).toBe(CALLSIGN);
      // Which plane, its callsign and when: no position.
      expect(Object.keys(JSON.parse((await stored(page, LAST_FLIGHT_KEY))!)).sort()).toEqual(["callsign", "icao24", "savedAt"]);

      await page.reload();
      await waitForMapReady(page);
      await expect(banner(page)).toContainText(CALLSIGN);
      await expect(page.locator(".details-panel")).toHaveCount(0); // offered, not opened
      const box = (await banner(page).boundingBox())!;
      expect(box.x).toBeGreaterThanOrEqual(0);
      expect(box.x + box.width).toBeLessThanOrEqual(viewport.width);
      await page.getByRole("button", { name: `Resume ${CALLSIGN}` }).click();
      await expect(page.locator(".details-panel")).toContainText(CALLSIGN);
      await expect(banner(page)).toHaveCount(0);
    });

    test("the units chosen in the legend apply at once and after a reload", async ({ page }) => {
      await mockFlightApi(page);
      await mockPlaneNow(page, { altitudeM: 10_000, velocityMs: 200, verticalRateMs: -5 });
      await seedLastFlight(page);
      await page.goto("/");
      await waitForMapReady(page);
      const legend = page.locator(name === "phone" ? ".map-legend-fab" : ".map-legend-toggle");
      const value = (label: string) => page.locator(".details-panel-fields > *").filter({ hasText: new RegExp(`^${label}`) });
      if (name === "desktop") {
        await page.getByRole("button", { name: `Resume ${CALLSIGN}` }).click();
        await expect(value("Altitude")).toContainText("10000 m");
      }
      await legend.click();
      await expect(page.getByRole("radio", { name: "Metres, km/h" })).toBeChecked();
      const choice = page.locator(".map-legend-units-choice label").last();
      if (name === "phone") expect((await choice.boundingBox())!.height).toBeGreaterThanOrEqual(44);
      await choice.click();
      expect(await stored(page, UNITS_KEY)).toBe("aviation");
      if (name === "desktop") {
        await expect(value("Altitude")).toContainText("32808 ft");
        await expect(value("Speed")).toContainText("389 kt");
        await expect(value("Vertical rate")).toContainText("-980 ft/min");
      }

      await page.reload();
      await waitForMapReady(page);
      await page.getByRole("button", { name: `Resume ${CALLSIGN}` }).click();
      await expect(value("Altitude")).toContainText("32808 ft");
    });

    test("the flight number suggests live flights while typing, one request per pause", async ({ page }) => {
      await mockFlightApi(page);
      await mockPlaneNow(page);
      const queries: string[] = [];
      let schedule = 0;
      page.on("request", (r) => {
        const url = new URL(r.url());
        if (url.pathname === "/api/flights/search") queries.push(url.searchParams.get("q") ?? "");
        if (url.pathname.startsWith("/api/schedule/search")) schedule++;
      });
      await page.goto("/");
      await waitForMapReady(page);
      await openSearch(page);
      await freezeClock(page);
      await flightField(page).pressSequentially(CALLSIGN.toLowerCase());
      expect(queries).toEqual([]);
      await page.clock.runFor(300);
      await expect(suggestions(page).filter({ hasText: CALLSIGN })).toBeVisible();
      expect(queries).toEqual([CALLSIGN]);
      expect(schedule).toBe(0); // the boards are asked on submit only
      await expect(page.locator("#flight-suggestions [aria-selected=true]")).toHaveCount(0);

      // Escape takes the list, not the panel; the text stays.
      await page.keyboard.press("Escape");
      await expect(suggestions(page)).toHaveCount(0);
      await expect(flightField(page)).toBeVisible();
      await expect(flightField(page)).toHaveValue(CALLSIGN.toLowerCase());

      // Picked with the keyboard, it opens the plane.
      await flightField(page).fill(CALLSIGN);
      await page.clock.runFor(300);
      await expect(suggestions(page).first()).toBeVisible();
      await page.keyboard.press("ArrowDown");
      await page.keyboard.press("Enter");
      await page.clock.resume();
      await expect(page.locator(".details-panel")).toContainText(CALLSIGN);
      expect(schedule).toBe(0);
    });
  });
}

test("Enter with no suggestion picked searches, and no late suggestion opens over the hits", async ({ page }) => {
  await mockFlightApi(page);
  await page.goto("/");
  await waitForMapReady(page);
  await freezeClock(page);
  await flightField(page).fill(CALLSIGN);
  await flightField(page).press("Enter");
  await page.clock.runFor(1000);
  await expect(page.locator(".flight-search-hit").first()).toBeVisible();
  await expect(suggestions(page)).toHaveCount(0);
});

test("typing on takes the suggestions that no longer match, before the new ones arrive", async ({ page }) => {
  await mockFlightApi(page);
  await page.goto("/");
  await waitForMapReady(page);
  await freezeClock(page);
  await flightField(page).fill(CALLSIGN.slice(0, 3));
  await page.clock.runFor(300);
  await expect(suggestions(page).filter({ hasText: CALLSIGN })).toBeVisible();
  await flightField(page).fill(CALLSIGN); // still a match: it stays, no flicker
  await expect(suggestions(page).filter({ hasText: CALLSIGN })).toBeVisible();
  await flightField(page).fill(`${CALLSIGN}9`);
  await expect(suggestions(page)).toHaveCount(0);
  await flightField(page).press("ArrowDown");
  await flightField(page).press("Enter"); // nothing to pick: the form's search
  await page.clock.runFor(1000);
  await expect(page.locator(".flight-search-message")).toHaveText("No matching flights. Type and registration are known only for planes looked up here before.");
  await expect(page.locator(".details-panel")).toHaveCount(0);
});

test("the suggestions return with the focus, but not after Escape", async ({ page }) => {
  await mockFlightApi(page);
  await page.goto("/");
  await waitForMapReady(page);
  await flightField(page).fill(CALLSIGN);
  await expect(suggestions(page).first()).toBeVisible();
  await page.getByRole("textbox", { name: "From airports" }).focus();
  await expect(suggestions(page)).toHaveCount(0);
  await flightField(page).focus();
  await expect(suggestions(page).filter({ hasText: CALLSIGN })).toBeVisible();

  // The browser refocuses the field with its window: a dismissed list stays shut.
  await page.keyboard.press("Escape");
  await expect(suggestions(page)).toHaveCount(0);
  await flightField(page).blur();
  await flightField(page).focus();
  await page.waitForTimeout(600); // past the debounce: nothing may open
  await expect(suggestions(page)).toHaveCount(0);
});

test("dismissing the offer forgets the flight", async ({ page }) => {
  await mockFlightApi(page);
  await mockPlaneNow(page);
  await seedLastFlight(page);
  await page.goto("/");
  await waitForMapReady(page);
  await banner(page).getByRole("button", { name: "Dismiss" }).click();
  await expect(banner(page)).toHaveCount(0);
  expect(await stored(page, LAST_FLIGHT_KEY)).toBeNull();
});

test("closing the flight forgets it", async ({ page }) => {
  await mockFlightApi(page);
  await mockPlaneNow(page);
  await seedLastFlight(page);
  await page.goto("/");
  await waitForMapReady(page);
  await page.getByRole("button", { name: `Resume ${CALLSIGN}` }).click();
  await expect(page.locator(".details-panel")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.locator(".details-panel")).toHaveCount(0);
  expect(await stored(page, LAST_FLIGHT_KEY)).toBeNull();
});

test("a plane that now flies as something else is not offered, and forgotten", async ({ page }) => {
  await mockFlightApi(page);
  await mockPlaneNow(page, { callsign: "OTHER1" });
  await seedLastFlight(page);
  await page.goto("/");
  await waitForMapReady(page);
  await expect.poll(() => stored(page, LAST_FLIGHT_KEY)).toBeNull();
  await expect(banner(page)).toHaveCount(0);
});

test("a flight open more than a day ago is not asked for", async ({ page }) => {
  await mockFlightApi(page);
  let asked = 0;
  await page.route("**/api/flights/*/live*", (route) => {
    asked++;
    return route.fulfill({ json: PLANE });
  });
  await seedLastFlight(page, { savedAt: Date.now() - 25 * 60 * 60 * 1000 });
  await page.goto("/");
  await waitForMapReady(page);
  await page.waitForTimeout(500); // nothing should happen
  expect(asked).toBe(0);
  await expect(banner(page)).toHaveCount(0);
});

/** A small drag by hand: only the visitor's own moves are saved. */
async function nudgeMap(page: Page): Promise<void> {
  const box = (await page.locator(".map-container").boundingBox())!;
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width / 2 + 20, box.y + box.height / 2, { steps: 4 });
  await page.mouse.up();
}

const COPENHAGEN = { lat: 55.62, lon: 12.65 };
const GOTHENBURG = { lat: 57.66, lon: 12.28 };
const savedView = async (page: Page) => JSON.parse((await stored(page, SAVED_VIEW_KEY)) ?? "null") as { lat: number; lon: number } | null;

test("a view around the visitor's own location is never saved, one elsewhere is", async ({ page, context }) => {
  await context.setGeolocation({ latitude: COPENHAGEN.lat, longitude: COPENHAGEN.lon });
  await mockFlightApi(page);
  await page.goto("/");
  await waitForMapReady(page);
  await context.grantPermissions(["geolocation"]);
  await clickLocate(page);
  await expect.poll(async () => (await mapCentre(page)).lat, { timeout: 30_000 }).toBeCloseTo(COPENHAGEN.lat, 1);
  await expect.poll(() => withMap(page, (m) => m.isMoving())).toBe(false);
  await nudgeMap(page);
  await page.waitForTimeout(1500); // past the save's debounce: nothing may be written
  expect(await savedView(page)).toBeNull();

  await setMapView(page, GOTHENBURG.lat, GOTHENBURG.lon, 9);
  await nudgeMap(page);
  await expect.poll(async () => (await savedView(page))?.lat).toBeCloseTo(GOTHENBURG.lat, 1);
});

/** The view as the server would get it: persist.ts copies it to a cookie. */
const viewCookies = async (page: Page) => (await page.context().cookies()).filter((c) => c.name.includes("lastView"));

test.describe("Point at a plane", () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });

  test("a view near the position it was given is kept neither in localStorage nor in the cookie", async ({ page, context }) => {
    await context.setGeolocation({ latitude: COPENHAGEN.lat, longitude: COPENHAGEN.lon });
    await mockFlightApi(page);
    await page.goto("/");
    await waitForMapReady(page);
    await context.grantPermissions(["geolocation"]); // after the opening view, so this feature alone reads it
    await page.locator(".flight-search-fab").click();
    await page.getByRole("button", { name: /Point at a plane/ }).click();
    const overlay = page.getByRole("dialog", { name: "Point at a plane" });
    await expect(overlay).toBeVisible();
    await expect(overlay).not.toContainText("Finding your location");
    await page.keyboard.press("Escape");
    await expect(overlay).toHaveCount(0);

    // Some 2 km off, as after zooming in on the surroundings.
    await setMapView(page, COPENHAGEN.lat + 0.01, COPENHAGEN.lon - 0.03, 10);
    await nudgeMap(page);
    await page.waitForTimeout(1500); // past the save's debounce: nothing may be written
    expect(await savedView(page)).toBeNull();
    expect(await viewCookies(page)).toEqual([]);

    // The same move elsewhere is saved, in both.
    await setMapView(page, GOTHENBURG.lat, GOTHENBURG.lon, 9);
    await nudgeMap(page);
    await expect.poll(async () => (await savedView(page))?.lat).toBeCloseTo(GOTHENBURG.lat, 1);
    expect(await viewCookies(page)).toHaveLength(1);
  });
});

test("a view around an earlier position of the same visit is not saved either", async ({ page, context }) => {
  await context.setGeolocation({ latitude: COPENHAGEN.lat, longitude: COPENHAGEN.lon });
  await mockFlightApi(page);
  await page.goto("/");
  await waitForMapReady(page);
  await context.grantPermissions(["geolocation"]);
  await clickLocate(page);
  await expect.poll(async () => (await mapCentre(page)).lat, { timeout: 30_000 }).toBeCloseTo(COPENHAGEN.lat, 1);
  await clickLocate(page); // follow
  await context.setGeolocation({ latitude: GOTHENBURG.lat, longitude: GOTHENBURG.lon });
  await expect.poll(async () => (await mapCentre(page)).lat, { timeout: 30_000 }).toBeCloseTo(GOTHENBURG.lat, 1);
  await expect.poll(() => withMap(page, (m) => m.isMoving())).toBe(false);

  await setMapView(page, COPENHAGEN.lat, COPENHAGEN.lon, 10);
  await nudgeMap(page);
  await page.waitForTimeout(1500); // past the save's debounce: nothing may be written
  expect(await savedView(page)).toBeNull();
  expect(await viewCookies(page)).toEqual([]);
});

test("a position that comes too late for the opening view still protects the view around it", async ({ page, context }) => {
  await context.grantPermissions(["geolocation"]);
  await page.addInitScript(({ lat, lon }) => {
    navigator.geolocation.getCurrentPosition = (ok) => {
      (window as unknown as { lateFix: () => void }).lateFix = () => ok({ coords: { latitude: lat, longitude: lon } } as GeolocationPosition);
    };
  }, COPENHAGEN);
  await mockFlightApi(page);
  await page.goto("/");
  await waitForMapReady(page); // the opening view gave up on the position
  await page.evaluate(() => (window as unknown as { lateFix: () => void }).lateFix());
  await setMapView(page, COPENHAGEN.lat, COPENHAGEN.lon, 10);
  await nudgeMap(page);
  await page.waitForTimeout(1500); // past the save's debounce: nothing may be written
  expect(await savedView(page)).toBeNull();
});

test("a stored view that turns out to be where the visitor is, is forgotten but still opened", async ({ page, context }) => {
  await context.grantPermissions(["geolocation"]);
  await context.setGeolocation({ latitude: COPENHAGEN.lat, longitude: COPENHAGEN.lon });
  await page.addInitScript(([k, v]) => localStorage.setItem(k, v), [SAVED_VIEW_KEY, JSON.stringify({ ...COPENHAGEN, zoom: 10, savedAt: Date.now() })]);
  await mockFlightApi(page);
  await page.goto("/");
  await waitForMapReady(page);
  expect((await mapCentre(page)).lat).toBeCloseTo(COPENHAGEN.lat, 1);
  await expect.poll(() => savedView(page)).toBeNull();
});

test("with a flight open, Escape closes the suggestions first, then the flight", async ({ page }) => {
  await mockFlightApi(page);
  await mockPlaneNow(page);
  await seedLastFlight(page);
  await page.goto("/");
  await waitForMapReady(page);
  await page.getByRole("button", { name: `Resume ${CALLSIGN}` }).click();
  await flightField(page).fill(CALLSIGN);
  await expect(suggestions(page).first()).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(suggestions(page)).toHaveCount(0);
  await expect(page.locator(".details-panel")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.locator(".details-panel")).toHaveCount(0);
});
