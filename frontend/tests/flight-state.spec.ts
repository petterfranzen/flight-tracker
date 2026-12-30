import { expect, test, type Locator, type Page } from "@playwright/test";
import { clickAirport, LIVE_FIXTURE, mockFlightApi, renderedAirports, renderedPlanes, searchFlight, seedWatched, setMapView, waitForMapReady } from "./helpers";
import { flightStateText, scheduledFlightText } from "../src/ui/flightStateText";
import type { FlightStatus, TrackState } from "../src/types/flight";

/**
 * One flight, one story: the server decides what a flight is doing
 * (FlightStatesTest.java has the rules) and every place says it in the same
 * words. The table: a state, its text, and how the map draws the plane. Each
 * row is then read in the search, the watched list, the airport sheet, the
 * plane's panel and the map, while the timetable still says "Scheduled".
 */

const MIN = 60_000;
const ICAO = "4ad001";
const LIVE_HIT = "4ad002";

interface Case {
  state: FlightStatus["state"];
  airport?: string;
  /** Minutes since the last report. */
  heard: number;
  track: TrackState;
  text: string;
  map: "drawn" | "dimmed" | "hidden";
}

const TABLE: Case[] = [
  { state: "ON_GROUND", airport: "ARN", heard: 4, track: "ON_GROUND", text: "On the ground at ARN", map: "drawn" },
  { state: "IN_AIR", heard: 1, track: "LIVE", text: "In the air now", map: "drawn" },
  { state: "QUIET", heard: 30, track: "COVERAGE_LOST", text: "In the air, last heard 30m ago", map: "drawn" },
  { state: "QUIET", heard: 180, track: "COVERAGE_LOST", text: "In the air, last heard 3h ago", map: "dimmed" },
  { state: "SHOULD_BE_LANDING", heard: 20, track: "COVERAGE_LOST", text: "Should be landing, last heard 20m ago", map: "drawn" },
  { state: "LANDED", heard: 5, track: "LANDED_INFERRED", text: "Landed", map: "drawn" },
  { state: "LANDED", heard: 60, track: "LANDED_INFERRED", text: "Landed", map: "hidden" },
  { state: "UNKNOWN", airport: "ARN", heard: 240, track: "COVERAGE_LOST", text: "Last seen at ARN 4h ago", map: "dimmed" },
  { state: "UNKNOWN", heard: 240, track: "COVERAGE_LOST", text: "Last seen 4h ago", map: "dimmed" },
];

const NOT_LEFT: FlightStatus = { state: "NOT_LEFT", airport: null, lastHeardAt: null };

/** With the board at "Landed", 15:31: said beside our own state, and as the timetable's while we have the plane in the air. */
const BOARD_LANDED = { statusCode: "LAN", status: "Landed", actual: "2026-11-02T14:31:00Z" };
const JUST_AFTER = Date.parse("2026-11-02T14:40:00Z");
const landedOnBoard = (c: Case) =>
  c.state === "LANDED" ? "Landed 15:31" : c.state === "ON_GROUND" ? `${c.text} · landed 15:31` : `${c.text} · timetable: landed 15:31`;

const scheduleRow = (flightStatus: FlightStatus, icao24: string | null) => ({
  flightNumber: "SK527", callsign: "SAS527", direction: "arrivals", airport: "ARN", departureIata: "LHR", arrivalIata: "ARN",
  scheduled: "2026-11-02T14:20:00Z", estimated: null, actual: null, gate: null, terminal: null, statusCode: "SCH", status: "Scheduled",
  icao24, airborne: flightStatus.state === "IN_AIR" || flightStatus.state === "QUIET" || flightStatus.state === "SHOULD_BE_LANDING" || flightStatus.state === "UNKNOWN", flightStatus,
});

async function open(page: Page, c: Case, { planeKnown = true, board = {}, now = Date.now() } = {}) {
  // A few seconds past the whole minute, so the age reads the same all through the test.
  const lastHeardAt = new Date(now - c.heard * MIN - 2_000).toISOString();
  const flightStatus: FlightStatus = { state: c.state, airport: c.airport ?? null, lastHeardAt };
  const plane = {
    ...LIVE_FIXTURE[0], icao24: ICAO, callsign: "SAS527", observedAt: lastHeardAt, latitude: 59.8, longitude: 18.3, state: c.track, onGround: c.state === "ON_GROUND",
    originAirport: "EGLL", originAirportIata: "LHR", destinationAirport: "ESSA", destinationAirportIata: "ARN", flightStatus,
  };
  await mockFlightApi(page);
  await seedWatched(page, [{ flightNumber: "SK527", date: "2026-11-02", airport: "ARN", label: "LHR → ARN" }]);
  await page.route("**/api/flights/live*", (r) => r.fulfill({ json: [plane] }));
  await page.route(`**/api/flights/${ICAO}/live*`, (r) => r.fulfill({ json: plane }));
  await page.route(`**/api/flights/${ICAO}/history*`, (r) => r.fulfill({ json: [plane] }));
  await page.route(`**/api/flights/${ICAO}/status`, (r) =>
    r.fulfill({
      json: {
        icao24: ICAO, state: c.track, confidence: 0.9, source: "physics", sourceKind: "inferred", lastSeenAt: lastHeardAt, lastSeenLat: plane.latitude, lastSeenLon: plane.longitude,
        lastSeenAirport: c.airport ?? null, estimate: null, landing: null, gate: null, terminal: null, confirmedAt: null, flightStatus,
      },
    }),
  );
  await page.route("**/api/schedule/search*", (r) => r.fulfill({ json: [{ ...(planeKnown ? scheduleRow(flightStatus, ICAO) : scheduleRow(NOT_LEFT, null)), ...board }] }));
  await page.route("**/api/flights/search*", (r) => r.fulfill({ json: [{ ...plane, icao24: LIVE_HIT, callsign: "SAS5270" }] }));
  await page.route("**/api/airports/flights*", (r) =>
    r.fulfill({ json: { departures: [], departureCount: 0, arrivals: [{ ...plane, atAirport: false, landed: c.state === "LANDED", etaMinutes: null, due: c.state === "SHOULD_BE_LANDING" }], arrivalCount: 1 } }),
  );
  await page.goto("/");
  await waitForMapReady(page);
}

test("the shared texts are the ones in the table", () => {
  const now = Date.parse("2026-11-02T12:00:00Z");
  for (const c of TABLE) {
    const status: FlightStatus = { state: c.state, airport: c.airport ?? null, lastHeardAt: new Date(now - c.heard * MIN).toISOString() };
    expect(flightStateText(status, now), c.state).toBe(c.text);
  }
  expect(flightStateText(NOT_LEFT, now)).toBeNull(); // the timetable speaks
});

for (const c of TABLE) {
  test(`${c.state}, heard ${c.heard} min ago${c.airport ? ` at ${c.airport}` : ""}: every place says "${c.text}"`, async ({ page }) => {
    await open(page, c);

    // The map.
    await setMapView(page, 59.7, 18.1, 9);
    await expect.poll(async () => (await renderedAirports(page)).some((a) => a.code === "ARN")).toBe(true);
    const onMap = async () => {
      const p = (await renderedPlanes(page)).find((r) => r.icao24 === ICAO);
      return !p ? "hidden" : p.dimmed ? "dimmed" : "drawn";
    };
    await expect.poll(onMap).toBe(c.map);

    // The search (the timetable's row, and a plane no board lists) and the watched list.
    const hit = await searchFlight(page, "SK527", "SK527 LHR → ARN");
    await expect(hit.locator(".flight-search-detail")).toHaveText(`arr 15:20 · ${c.text}`);
    await expect(page.locator(".flight-search-hit--live .flight-search-detail")).toHaveText(new RegExp(`^${c.text} · `));
    const watched = page.locator(".flight-search-item");
    await expect(watched.locator(".flight-search-detail")).toHaveText(`arr 15:20 · ${c.text}`);
    await expect(watched.getByRole("button", { name: "Go to SK527" })).toBeVisible();

    // The airport sheet. In the air as usual it shows the ETA, or nothing when there is none.
    await expect(async () => {
      await clickAirport(page, "ARN");
      await expect(page.locator(".details-panel-eyebrow")).toHaveText(/airport/i, { timeout: 1_000 });
    }).toPass({ timeout: 10_000 });
    const usual = c.state === "IN_AIR";
    const row = page.locator(".details-panel-flight");
    await expect(row).toHaveText(`SAS527 LHR → ARN${usual ? "" : ` ${c.text}`}`);

    // The plane's panel. In the air as usual its live values say so; "last seen" is its last line.
    await hit.getByRole("button", { name: "Go to" }).click();
    await expect(page.getByText(`ICAO24 ${ICAO.toUpperCase()}`)).toBeVisible();
    const line = page.locator(".details-panel-status");
    if (c.state === "UNKNOWN") await expect(page.locator(".details-panel-updated")).toHaveText(`⚠ ${c.text}`);
    else if (!usual) await expect(line).toContainText(c.text);
    if (usual || c.state === "UNKNOWN") await expect(line).toHaveCount(0);
  });
}

test("the timetable's landing time shows beside every state", () => {
  const now = JUST_AFTER;
  for (const c of TABLE) {
    const status: FlightStatus = { state: c.state, airport: c.airport ?? null, lastHeardAt: new Date(now - c.heard * MIN).toISOString() };
    const row = { ...scheduleRow(status, ICAO), ...BOARD_LANDED, direction: "arrivals" as const };
    expect(scheduledFlightText(row, row.status, now), c.text).toBe(landedOnBoard(c));
  }
});

for (const c of TABLE.filter((x) => x.state === "SHOULD_BE_LANDING" || (x.state === "UNKNOWN" && x.airport))) {
  test(`${c.state}, and the timetable says landed: the search and the watched list give its time, on a phone too`, async ({ page }) => {
    await page.setViewportSize({ width: 360, height: 740 });
    // On the day itself: a flight that landed longer ago has left the watched list.
    await page.clock.setFixedTime(JUST_AFTER);
    await open(page, c, { board: BOARD_LANDED, now: JUST_AFTER });
    await page.locator(".flight-search-fab").click();
    const says = async (detail: Locator) => {
      await expect(detail).toHaveText(`arr 15:20 · ${landedOnBoard(c)}`);
      const box = (await detail.boundingBox())!;
      expect(box.x + box.width).toBeLessThanOrEqual(360);
    };
    await says(page.locator(".flight-search-item .flight-search-detail"));
    await says((await searchFlight(page, "SK527", "SK527 LHR → ARN")).locator(".flight-search-detail"));
  });
}

test("NOT_LEFT: no plane is known, so the timetable speaks", async ({ page }) => {
  await open(page, TABLE[1], { planeKnown: false });
  const hit = await searchFlight(page, "SK527", "SK527 LHR → ARN");
  await expect(hit.locator(".flight-search-detail")).toHaveText("arr 15:20 · Scheduled");
  await expect(hit.getByRole("button", { name: "Go to" })).toHaveCount(0);
  const watched = page.locator(".flight-search-item");
  await expect(watched.locator(".flight-search-detail")).toHaveText("arr 15:20 · Scheduled");
  await expect(watched.locator(".flight-search-ground")).toHaveText("not airborne yet");
});
