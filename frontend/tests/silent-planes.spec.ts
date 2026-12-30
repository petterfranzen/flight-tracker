import { expect, test, type Page, type WebSocketRoute } from "@playwright/test";
import { newerOf, type AsOfMarker } from "../src/map/asOf";
import type { FlightPosition } from "../src/types/flight";
import { flightStatusOf, getUncertaintyRings, LIVE_FIXTURE, mockFlightApi, planeTarget, renderedPlanes, renderedRoute, seedWatched, setMapView, waitForMapReady, waitForPlanes } from "./helpers";

// A plane silent for 2 hours leaves the map, and the server's guess at where it
// is goes with it (FlightStates.onMap): from then on /live leaves it out, and
// /live for that plane, /status and the search answer with where it was last
// heard from. Here: an open panel, a plane found by searching, one heard again, and a
// shared link, a favourite and a watched flight.

test.setTimeout(120_000);

const HOUR = 3_600_000;
const plane = LIVE_FIXTURE.find((p) => p.icao24 === "4d00d9")!;
const heardAt = Date.parse(plane.observedAt);
/** Ahead of it (it heads 220°), as a real guess is: one behind it would be dropped for the last report anyway. */
const ESTIMATE = { latitude: plane.latitude - 0.05, longitude: plane.longitude - 0.08 };
const HEARD_AGAIN = { latitude: plane.latitude + 0.12, longitude: plane.longitude + 0.12 };

/** Its last minute as reported, ending at the fixture's position. */
const HISTORY = [40, 30, 20, 10, 0].map((s) => ({
  ...plane, observedAt: new Date(heardAt - s * 1000).toISOString(), latitude: plane.latitude - s * 0.0003, longitude: plane.longitude - s * 0.0003,
}));

/** What the server knows. `heard`: a report that ended the silence. */
interface Server {
  says: "on the map" | "silent for hours" | "heard again";
  heard?: FlightPosition;
}

async function boot(page: Page, server: Server, silentFor: number, path = "/", prepare?: () => Promise<unknown>): Promise<WebSocketRoute[]> {
  const sockets: WebSocketRoute[] = [];
  await page.clock.install({ time: heardAt + silentFor });
  await mockFlightApi(page);
  await page.routeWebSocket("**/ws/live", (ws) => void sockets.push(ws));
  const others = LIVE_FIXTURE.filter((p) => p.icao24 !== plane.icao24);
  const now = () => (server.heard ?? (server.says === "on the map" ? { ...plane, ...ESTIMATE } : plane));
  await page.route(/\/api\/flights\/live\?/, (route) => route.fulfill({ json: server.says === "silent for hours" ? others : [...others, now()] }));
  await page.route("**/api/flights/4d00d9/live*", (route) => route.fulfill({ json: now() }));
  await page.route("**/api/flights/4d00d9/status", (route) => {
    if (server.heard) return route.fulfill({ status: 404, json: {} }); // reporting: nothing to track
    const onMap = server.says === "on the map";
    return route.fulfill({
      json: {
        icao24: plane.icao24, state: "COVERAGE_LOST", confidence: 0.85, source: "physics", sourceKind: "inferred",
        lastSeenAt: plane.observedAt, lastSeenLat: plane.latitude, lastSeenLon: plane.longitude,
        estimate: onMap ? { lat: ESTIMATE.latitude, lon: ESTIMATE.longitude, radiusM: 1800, at: plane.observedAt, landingProbability: 0.4 } : null,
        landing: null, gate: null, terminal: null, confirmedAt: null,
        flightStatus: onMap ? flightStatusOf("COVERAGE_LOST", plane.observedAt) : { state: "UNKNOWN", airport: null, lastHeardAt: plane.observedAt },
      },
    });
  });
  await page.route("**/api/flights/4d00d9/history*", (route) => route.fulfill({ json: server.heard ? [...HISTORY, server.heard] : HISTORY }));
  await page.route("**/api/flights/search*", (route) => route.fulfill({ json: [{ ...now(), flightStatus: { state: "UNKNOWN", airport: null, lastHeardAt: plane.observedAt } }] }));
  await prepare?.();
  await page.goto(path);
  await waitForMapReady(page, 30_000);
  await setMapView(page, plane.latitude, plane.longitude, 10);
  await waitForPlanes(page, 1, 30_000);
  return sockets;
}

const drawnAt = async (page: Page) => {
  const p = (await renderedPlanes(page)).find((x) => x.icao24 === plane.icao24);
  return p ? { latitude: +p.lat.toFixed(4), longitude: +p.lon.toFixed(4) } : null;
};
const place = (p: { latitude: number; longitude: number }) => ({ latitude: +p.latitude.toFixed(4), longitude: +p.longitude.toFixed(4) });
const updated = (page: Page) => page.locator(".details-panel-updated");

test("an open panel stays when its plane leaves the map: the marker goes back to where it was last heard from, and closing the panel removes it", async ({ page }) => {
  const server: Server = { says: "on the map" };
  await boot(page, server, 2 * HOUR - 60_000);
  await expect.poll(() => drawnAt(page)).toEqual(place(ESTIMATE));
  await planeTarget(page, plane.icao24).click();
  await expect(page.getByText("ICAO24 4D00D9")).toBeVisible();
  await expect.poll(async () => (await getUncertaintyRings(page)).length).toBe(1);

  server.says = "silent for hours";
  await page.clock.runFor(80_000); // past the 2 hours, and the panel's next poll
  await expect.poll(() => drawnAt(page), { timeout: 15_000 }).toEqual(place(plane));
  await expect(updated(page)).toHaveText(/^⚠ Last seen 2h.* ago$/);
  await expect.poll(async () => (await getUncertaintyRings(page)).length).toBe(0); // no guess left at where it is
  // The trail ends there too, not at the guess.
  await expect.poll(async () => (await renderedRoute(page)).trail.at(-1)?.at(-1)).toEqual([plane.latitude, plane.longitude]);

  await page.locator(".details-panel").getByRole("button", { name: /close/i }).first().click();
  await page.clock.runFor(80_000); // the map's next refresh
  await expect.poll(() => drawnAt(page)).toBeNull();
  expect((await renderedPlanes(page)).length).toBeGreaterThan(0); // the others are still there
});

test("a plane that has left the map is found by searching, opens where it was last heard from, and comes back without a jump in its trail", async ({ page }) => {
  const server: Server = { says: "silent for hours" };
  const sockets = await boot(page, server, 3 * HOUR);
  await expect.poll(() => drawnAt(page)).toBeNull();

  const field = page.getByRole("textbox", { name: "Flight number" });
  if (!(await field.isVisible())) await page.locator(".flight-search-fab").click();
  await field.fill(plane.callsign!);
  const hit = page.locator("#flight-suggestions").getByRole("option");
  await expect(hit).toContainText(/Last seen 3h.* ago$/);
  await hit.click();
  await expect.poll(() => drawnAt(page), { timeout: 15_000 }).toEqual(place(plane));
  await expect(updated(page)).toHaveText(/^⚠ Last seen 3h.* ago$/);
  await expect.poll(async () => (await renderedRoute(page)).trail.at(-1)?.at(-1)).toEqual([plane.latitude, plane.longitude]);
  const flown = (await renderedRoute(page)).trail;

  // Heard again, far from there.
  const observedAt = new Date(await page.evaluate(() => Date.now())).toISOString();
  server.heard = { ...plane, observedAt, ...HEARD_AGAIN };
  server.says = "heard again";
  sockets.at(-1)!.send(JSON.stringify({ icao24: plane.icao24, callsign: plane.callsign, observedAt, ...HEARD_AGAIN, headingDeg: 45, onGround: false }));
  await expect.poll(() => drawnAt(page), { timeout: 15_000 }).toEqual(place(HEARD_AGAIN));
  // What it flew before stands, and the time without reports is the dashed line, not a solid one across.
  await expect
    .poll(async () => (await renderedRoute(page)).gaps.at(-1))
    .toEqual([[plane.latitude, plane.longitude], [HEARD_AGAIN.latitude, HEARD_AGAIN.longitude]]);
  expect((await renderedRoute(page)).trail.slice(0, flown.length)).toEqual(flown);
  await expect(updated(page)).not.toContainText("Last seen");
});

// With the time of the flight, as the share button writes it. One without gets "isn't being tracked now" for an overdue plane (links.spec.ts).
test("a shared link to a plane that has left the map opens it where it was last heard from", async ({ page }) => {
  await boot(page, { says: "silent for hours" }, 3 * HOUR, `/?flight=${plane.callsign}&plane=${plane.icao24}&at=${plane.observedAt.slice(0, 13)}`);
  await expect(page.getByText("ICAO24 4D00D9")).toBeVisible();
  await expect.poll(() => drawnAt(page), { timeout: 15_000 }).toEqual(place(plane));
  await expect(updated(page)).toHaveText(/^⚠ Last seen 3h.* ago$/);
});

test("a favourite that has left the map is still in the list and opens where it was last heard from", async ({ page }) => {
  await boot(page, { says: "silent for hours" }, 3 * HOUR, "/", () =>
    page.addInitScript((f) => localStorage.setItem("flighttracker:favoriteAircraft", JSON.stringify([f])), { icao24: plane.icao24, registration: null, callsign: plane.callsign }),
  );
  await expect.poll(() => drawnAt(page)).toBeNull();
  await page.locator(".favorites-panel-toggle, .favorites-panel-fab").filter({ visible: true }).first().click();
  await page.locator(".favorites-panel-item-select", { hasText: plane.callsign! }).click();
  await expect.poll(() => drawnAt(page), { timeout: 15_000 }).toEqual(place(plane));
  await expect(updated(page)).toHaveText(/^⚠ Last seen 3h.* ago$/);
});

test("a watched flight whose plane has left the map keeps its row, and its plane is drawn where it was last heard from", async ({ page }) => {
  const date = new Date(heardAt + 3 * HOUR).toLocaleDateString("sv-SE", { timeZone: "Europe/Stockholm" });
  const scheduled = new Date(heardAt).toISOString();
  const row = {
    flightNumber: "SK2112", callsign: plane.callsign, direction: "arrivals", airport: "ARN", departureIata: "LHR", arrivalIata: "ARN",
    scheduled, estimated: scheduled, actual: null, gate: null, terminal: null, statusCode: "SCH", status: "Scheduled", icao24: plane.icao24, airborne: true,
  };
  await boot(page, { says: "silent for hours" }, 3 * HOUR, "/", async () => {
    await page.route("**/api/schedule/search*", (route) => route.fulfill({ json: [row] }));
    await seedWatched(page, [{ flightNumber: "SK2112", date, airport: "ARN", label: "LHR → ARN" }]);
  });
  await expect(page.locator(".flight-search-item")).toContainText("SK2112");
  await expect.poll(() => drawnAt(page), { timeout: 15_000 }).toEqual(place(plane));
  expect((await renderedPlanes(page)).find((p) => p.icao24 === plane.icao24)?.watched).toBe(true);
});

test("the same report's further position wins while the plane is recently heard, the latest answer once it has been silent for hours", () => {
  const at = (latitude: number, sinceHeardMs: number): AsOfMarker => ({ ...plane, headingDeg: 0, latitude, asOf: heardAt + sinceHeardMs });
  const guess = at(60, HOUR);
  expect(newerOf(guess, at(59, HOUR + 1))).toBe(guess);
  const lastHeard = at(59, 2 * HOUR);
  expect(newerOf(guess, lastHeard)).toBe(lastHeard);
  // An answer from before it, landing late, does not bring the guess back.
  expect(newerOf(lastHeard, at(60, 2 * HOUR - 1)).latitude).toBe(59);
});
