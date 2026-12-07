import { expect, test } from "@playwright/test";
import { LIVE_FIXTURE, mockFlightApi, planeLayerIds, renderedPlanes, renderedWatchedAirports, searchFlight, seedWatched, setMapView, waitForMapReady, withMap } from "./helpers";

// The app boots MapLibre under software WebGL: a couple of map views and a
// background poll per test need more than the default test budget on a busy box.
test.setTimeout(60_000);

// What watching a flight is for: the watched plane is highlighted on the map,
// Go to flies to it from the watched list, a search for it shows it as watched
// (airborne or not), and a departure raises a toast - all from the background
// poll, not from a search.

const plane = LIVE_FIXTURE.find((p) => p.callsign === "SAS2112")!; // airborne in the fixture
const row = (airborne: boolean) => ({
  flightNumber: "SK2112",
  callsign: "SAS2112",
  direction: "arrivals",
  airport: "ARN",
  departureIata: "LHR",
  arrivalIata: "ARN",
  scheduled: "2026-11-02T10:05:00Z",
  estimated: "2026-11-02T10:20:00Z",
  actual: null,
  gate: "F12",
  terminal: "5",
  statusCode: "SCH",
  status: "Scheduled",
  icao24: airborne ? plane.icao24 : null,
  airborne,
});
const TODAY = new Date().toLocaleDateString("sv-SE", { timeZone: "Europe/Stockholm" });
const WATCHED = [{ flightNumber: "SK2112", date: TODAY, airport: "ARN", label: "LHR → ARN" }];

test("a watched, airborne flight is highlighted, drawn among traffic and exempt from declutter", async ({ page }) => {
  await mockFlightApi(page);
  // The viewport's /live omits the watched plane (so it can only be drawn from
  // the watch poll's kept position) but carries a decoy at exactly that
  // position: ordinary traffic there is hidden by declutter, a watched plane is not.
  const decoy = { ...plane, icao24: "abcdef", callsign: "DECOY" };
  await page.route(/\/api\/flights\/live\?/, (route) => route.fulfill({ json: [...LIVE_FIXTURE.filter((p) => p.icao24 !== plane.icao24), decoy] }));
  await page.route("**/api/schedule/search*", (route) => route.fulfill({ json: [row(true)] }));
  await seedWatched(page, WATCHED);
  await page.goto("/");
  await waitForMapReady(page);
  await setMapView(page, plane.latitude, plane.longitude, 8);

  // Waited on as a whole: the watched plane is drawn from the watch poll's own
  // position before the viewport's /live response lands, so "an ordinary plane
  // is drawn too" is only true once both sources are in.
  await expect
    .poll(
      async () => {
        const planes = await renderedPlanes(page);
        return (
          planes.find((p) => p.icao24 === plane.icao24)?.watched === true &&
          planes.some((p) => !p.watched && !p.selected && p.icao24 !== plane.icao24) &&
          // The decoy at the watched plane's exact spot stays hidden (declutter).
          !planes.some((p) => p.icao24 === "abcdef")
        );
      },
      { timeout: 10_000 },
    )
    .toBe(true);
});

test("Go to flies the map to the watched plane from the watched list", async ({ page }) => {
  await mockFlightApi(page);
  await page.route("**/api/schedule/search*", (route) => route.fulfill({ json: [row(true)] }));
  await seedWatched(page, WATCHED);
  await page.goto("/");
  await waitForMapReady(page);
  await setMapView(page, plane.latitude, plane.longitude, 10);

  // The row is there at once (the list is local); its Go to comes with the
  // airborne state from the background poll.
  const item = page.locator(".flight-search-item");
  await expect(item).toContainText("SK2112");
  await item.getByRole("button", { name: "Go to" }).click();

  await expect
    .poll(async () => (await renderedPlanes(page)).some((p) => p.icao24 === plane.icao24 && p.selected), { timeout: 10_000 })
    .toBe(true);
  // The map actually moved to it.
  await expect
    .poll(
      async () => {
        const c = await withMap(page, (map) => map.getCenter());
        return Math.hypot(c.lat - plane.latitude, c.lon - plane.longitude);
      },
      { timeout: 10_000 },
    )
    .toBeLessThan(0.5);
});

test("a search shows a watched flight as Watching before it is airborne, and its origin is marked", async ({ page }) => {
  await mockFlightApi(page);
  await page.route("**/api/schedule/search*", (route) => route.fulfill({ json: [row(false)] }));
  await seedWatched(page, WATCHED);
  await page.goto("/");
  await waitForMapReady(page);
  // Look at the departure airport (LHR), where the not-yet-airborne marker is.
  await setMapView(page, 51.47, -0.45, 7);

  // Not-yet-airborne watched flight: its origin airport is ringed on the map.
  await expect
    .poll(async () => (await renderedWatchedAirports(page)).some((a) => a.code === "LHR" && a.flightNumber === "SK2112"), { timeout: 10_000 })
    .toBe(true);

  // Typed as the IATA number: the schedule hit is already watched, with no Go to yet.
  const hit = await searchFlight(page, "SK2112", "SK2112 LHR → ARN");
  await expect(hit.getByRole("button", { name: "Watching" })).toBeDisabled();
  await expect(hit.locator(".flight-search-goto")).toHaveCount(0);
  await expect(page.locator(".flight-search-item .flight-search-ground")).toHaveText("not airborne yet");
});

test("a watched flight going airborne raises a toast once, and is drawn on the map", async ({ page }) => {
  await page.clock.install();
  await mockFlightApi(page);
  let airborne = false;
  // Recorded so the second poll below is proven to have run, not merely waited for.
  const searches: string[] = [];
  await page.route("**/api/schedule/search*", (route) => {
    searches.push(route.request().url());
    return route.fulfill({ json: [row(airborne)] });
  });
  await seedWatched(page, WATCHED);
  await page.goto("/");
  await waitForMapReady(page);

  // Not airborne on the first poll: no toast.
  expect(await page.locator(".watch-toast").isVisible()).toBe(false);

  // It departs; the two-tick take-off rule needs two 60 s polls to confirm it.
  // Wait for each poll to land (its request, then the drawn plane) before the
  // next tick, so the second tick is the second poll and not a skipped one.
  await expect.poll(() => searches.length, { timeout: 10_000 }).toBeGreaterThan(0);
  airborne = true;
  const firstTick = searches.length;
  await page.clock.runFor(61_000);
  await expect.poll(() => searches.length, { timeout: 10_000 }).toBeGreaterThan(firstTick);
  await expect.poll(async () => (await planeLayerIds(page)).includes(plane.icao24), { timeout: 10_000 }).toBe(true);
  await expect(page.locator(".watch-toast")).toBeHidden();
  await page.clock.runFor(61_000);

  const toast = page.locator(".watch-toast");
  await expect(toast).toBeVisible();
  await expect(toast).toContainText("SK2112 LHR → ARN is airborne.");

  // The plane is drawn (a source-level read: the clock holds the frames).
  await expect.poll(async () => (await planeLayerIds(page)).includes(plane.icao24), { timeout: 10_000 }).toBe(true);

  // It fires once, not once per poll: dismiss it, then let another poll see the
  // same flight still airborne. The poll runs (a fresh schedule request) and
  // raises no second toast.
  await toast.locator(".watch-toast-close").click();
  await expect(toast).toBeHidden();
  const pollsBefore = searches.length;
  await page.clock.runFor(61_000);
  await expect.poll(() => searches.length, { timeout: 10_000 }).toBeGreaterThan(pollsBefore);
  await expect.poll(() => toast.isVisible(), { timeout: 10_000 }).toBe(false);
});

test("Go to on an unwatched result selects the plane but keeps no watched extra", async ({ page }) => {
  await mockFlightApi(page);
  // The viewport's /live omits the plane, so only a watched extra (watchedLive)
  // could draw it — a plane merely jumped to must not become one.
  await page.route(/\/api\/flights\/live\?/, (route) => route.fulfill({ json: LIVE_FIXTURE.filter((p) => p.icao24 !== plane.icao24) }));
  await page.route("**/api/schedule/search*", (route) => route.fulfill({ json: [row(true)] }));
  await page.goto("/");
  await waitForMapReady(page);
  await setMapView(page, plane.latitude, plane.longitude, 12);

  // An unwatched search hit still offers Go to; it selects and centres the
  // plane.  The plane, not being watched, must not be stored in watchedLive,
  // so the watched-extras set stays empty on the next render.  The store is a
  // direct check; declutter can't mask an entry that is there.
  const hit = await searchFlight(page, "SK2112", "SK2112 LHR → ARN");
  await hit.getByRole("button", { name: "Go to" }).click();
  await expect
    .poll(async () => (await renderedPlanes(page)).some((p) => p.icao24 === plane.icao24 && p.selected), { timeout: 10_000 })
    .toBe(true);
  await expect
    .poll(async () => page.evaluate((icao) => !!(window as any).__watchedLive?.has(icao), plane.icao24), { timeout: 5_000 })
    .toBe(false);
});
