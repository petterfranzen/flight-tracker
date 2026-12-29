import { expect, test, type Page } from "@playwright/test";
import { mockFlightApi, planeTarget, renderedPlanes, setMapView, waitForMapReady, waitForPlanes, withMap } from "./helpers";
import type { FlightMap } from "../src/map/map";

// The phone's sheet changes height while the map is still flying to a selection. MapLibre
// then lands off centre, so map.ts glides the rest. That must not get in the way of what
// waits for the flight to end: the pan to a confirmed gate, and the gate-lookup flight.

test.use({ viewport: { width: 390, height: 844 }, timezoneId: "UTC" });

const ICAO = "4ca086";
const RUNWAY_END = { lat: 59.647, lon: 17.919 };
const GATE_E5B = { lat: 59.65311, lon: 17.93033 };
const GROUND_ZOOM = 16; // GROUND_SELECTED_ZOOM in src/map/map.ts

const camera = (page: Page) => withMap(page, (m) => ({ ...m.getCenter(), zoom: m.getZoom(), moving: m.isMoving() }));

/** Records every flight, pan and moveend from here on, so a test can tell a landed camera from one between moves. */
const recordMoves = (page: Page) =>
  page.locator(".map-container").evaluate((el) => {
    const map = (el as unknown as { _flightMap: FlightMap })._flightMap;
    const w = window as unknown as { _moves: string[] };
    w._moves = [];
    const { flyTo, panTo } = map;
    map.flyTo = (...a) => (w._moves.push("flyTo"), flyTo.apply(map, a));
    map.panTo = (...a) => (w._moves.push("panTo"), panTo.apply(map, a));
    map.on("moveend", () => w._moves.push("moveend"));
  });
const moves = (page: Page) => page.evaluate(() => (window as unknown as { _moves: string[] })._moves);

/** Selects a plane last seen at the runway end, whose gate is confirmed `statusDelayMs` after it is asked for. */
async function selectAtGate(page: Page, gate: string, statusDelayMs: number) {
  const seenMs = Date.now() - 3_600_000;
  const seen = new Date(seenMs).toISOString();
  const live = {
    id: 1, icao24: ICAO, callsign: "SAS086", observedAt: seen, latitude: RUNWAY_END.lat, longitude: RUNWAY_END.lon,
    altitudeM: null, velocityMs: 6, headingDeg: 190, verticalRateMs: null, onGround: true, agentSource: "opensky", state: "AT_GATE",
  };
  const status = {
    icao24: ICAO, state: "AT_GATE", confidence: 1, source: "swedavia", sourceKind: "confirmed",
    lastSeenAt: seen, lastSeenLat: RUNWAY_END.lat, lastSeenLon: RUNWAY_END.lon, estimate: null,
    landing: { airportIcao: "ESSA", runway: "19R", touchdownAt: new Date(seenMs - 300_000).toISOString() },
    gate, terminal: "5", confirmedAt: new Date(seenMs + 180_000).toISOString(),
  };
  await mockFlightApi(page);
  await page.route("**/api/flights/live*", (r) => r.fulfill({ json: [live] }));
  await page.route(`**/api/flights/${ICAO}/live*`, (r) => r.fulfill({ json: live }));
  await page.route(`**/api/flights/${ICAO}/history*`, (r) => r.fulfill({ json: [live] }));
  await page.route(`**/api/flights/${ICAO}/status`, async (r) => {
    await new Promise((done) => setTimeout(done, statusDelayMs));
    await r.fulfill({ json: status });
  });
  await page.goto("/");
  await waitForMapReady(page);
  await setMapView(page, RUNWAY_END.lat, RUNWAY_END.lon, 12);
  await waitForPlanes(page);
  await expect.poll(async () => (await camera(page)).moving).toBe(false);
  await recordMoves(page);
  await planeTarget(page, ICAO).click();
}

for (const delay of [0, 300, 600]) {
  test(`gate confirmed after ${delay} ms: the camera ends on the gate`, async ({ page }) => {
    await selectAtGate(page, "E5B", delay);
    await expect(async () => {
      const at = await camera(page);
      expect(at.moving).toBe(false);
      expect(at.zoom).toBeCloseTo(GROUND_ZOOM, 6);
      expect(at.lat).toBeCloseTo(GATE_E5B.lat, 4);
      expect(at.lon).toBeCloseTo(GATE_E5B.lon, 4);
    }).toPass({ timeout: 15_000 });
    await page.waitForTimeout(1_000); // asserting that nothing takes it away again
    expect((await camera(page)).lat).toBeCloseTo(GATE_E5B.lat, 4);
    expect((await renderedPlanes(page)).some((p) => p.icao24 === ICAO && p.selected)).toBe(true);
  });
}

test("a gate the index cannot place: one flight, then the pan to its approximate spot", async ({ page }) => {
  // Its lookup waits for the flight to end, and that lands with the gate's tiles in reach.
  // A flight that looks ended half-way starts the lookup's own flight on top of it.
  await selectAtGate(page, "Z99", 100);
  await expect(async () => {
    const at = await camera(page);
    const plane = (await renderedPlanes(page)).find((p) => p.icao24 === ICAO && p.selected)!;
    expect(plane.label).toContain("Z99");
    expect(at.moving).toBe(false);
    expect(at.zoom).toBeCloseTo(GROUND_ZOOM, 6);
    expect(at.lat).not.toBeCloseTo(RUNWAY_END.lat, 4); // the spot is some 260 m from the last report
    expect(at.lat).toBeCloseTo(plane.lat, 5);
    expect(at.lon).toBeCloseTo(plane.lon, 5);
  }).toPass({ timeout: 15_000 });
  await page.waitForTimeout(1_000); // asserting that no second flight starts
  expect((await moves(page)).filter((m) => m === "flyTo")).toHaveLength(1);
});

/** Flies to the runway end and changes the map's height `steps` times on the way. Resolves in flight. */
const flyAndShrink = (page: Page, steps: number) =>
  page.locator(".map-container").evaluate(
    async (el, { at, zoom, steps }) => {
      const map = (el as unknown as { _flightMap: FlightMap })._flightMap;
      const height = el.clientHeight;
      map.flyTo([at.lat, at.lon], zoom, 3_000); // slow, so a busy machine is still in flight after the last step
      await new Promise<void>((done) => {
        const under = () => {
          if (map.getZoom() < 12.5) return;
          map.off("move", under);
          done();
        };
        map.on("move", under);
      });
      for (let i = 1; i <= steps; i++) {
        for (const box of [el.parentElement!, el as HTMLElement]) box.style.height = `${height - (66 * i) / steps}px`;
        map.resize();
        await new Promise(requestAnimationFrame);
      }
      return { moving: map.isMoving(), shrunk: height - map.getSize().y };
    },
    { at: RUNWAY_END, zoom: GROUND_ZOOM, steps },
  );

async function openMap(page: Page) {
  await mockFlightApi(page);
  await page.goto("/");
  await waitForMapReady(page);
  await setMapView(page, RUNWAY_END.lat, RUNWAY_END.lon, 12);
  await recordMoves(page);
}

for (const steps of [1, 11]) {
  test(`the map shrinks in flight, in ${steps} step(s): one flight, one glide, and the target in the middle`, async ({ page }) => {
    await openMap(page);
    expect(await flyAndShrink(page, steps)).toEqual({ moving: true, shrunk: 66 });
    await expect.poll(() => moves(page), { timeout: 10_000 }).toEqual(["flyTo", "panTo", "moveend", "moveend"]);
    const at = await camera(page);
    expect(at.zoom).toBeCloseTo(GROUND_ZOOM, 6);
    expect(at.lat).toBeCloseTo(RUNWAY_END.lat, 6);
    expect(at.lon).toBeCloseTo(RUNWAY_END.lon, 6);
  });
}

test("a move that takes over after the shrink wins: no glide back", async ({ page }) => {
  await openMap(page);
  await flyAndShrink(page, 1);
  await withMap(page, (m) => m.panTo([59.7, 18], 300));
  await expect.poll(async () => (await camera(page)).moving, { timeout: 10_000 }).toBe(false);
  await page.waitForTimeout(500); // asserting that nothing moves it back
  const at = await camera(page);
  expect(at.lat).toBeCloseTo(59.7, 6);
  expect(at.lon).toBeCloseTo(18, 6);
});
