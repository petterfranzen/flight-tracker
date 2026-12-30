import { expect, type Page, type TestInfo } from "@playwright/test";
import { clusterMockFleet, onePerCell } from "../../src/api/mockFleet";
import type { LiveMarker } from "../../src/types/flight";
import { SPEED_DEG_PER_S, World, type SimAircraft } from "./world";
import { OPENFREEMAP_TILEJSON } from "../fixtures/basemap";
import { TEST_HOME, waitForMapReady } from "../helpers";

/**
 * The scenarios' fake backend, basemap and checks.
 *
 * Backend: every REST endpoint the app calls is served from the World, at
 * the moment of the request, and a WebSocket pushes the current position of
 * every aircraft inside the last reported /live viewport every
 * WS_PUSH_INTERVAL_MS — the same shape and filtering as the real server.
 *
 * Basemap: OpenFreeMap is stubbed with empty vector tiles, so the cyberpunk
 * style renders its land background and graticule — enough to tell a
 * rendered map from a blank or dead canvas, offline and deterministically.
 */

export const WS_PUSH_INTERVAL_MS = 2_000;
// How far a marker may trail the truth: one push interval, the app's 250ms
// batching, and slack for a busy CI runner.
const MAX_LAG_S = (WS_PUSH_INTERVAL_MS + 2_500) / 1000;
export const POSITION_TOLERANCE_DEG = SPEED_DEG_PER_S * MAX_LAG_S;
// Zoomed out (below the individual-marker zoom) the drawn aircraft come from
// the overview, refetched every OVERVIEW_REFRESH_MS rather than pushed, so
// they may trail by that plus a request and CI slack: ~2 km, under 2 px there.
const OVERVIEW_MAX_LAG_S = 10 + 5;
const OVERVIEW_ZOOM_BELOW = 8;

// cyberpunkMapStyle.ts LAND, the background every rendered frame shows.
const LAND_RGB: [number, number, number] = [0x6b, 0x14, 0x20];

type Bbox = { latMin: number; latMax: number; lonMin: number; lonMax: number };

export interface Harness {
  world: World;
  pageErrors: string[];
  /** Calls to /api/agents/restart (should only ever be page load / Resume). */
  restarts: number;
  step(name: string, fn?: () => Promise<void>): Promise<void>;
  /** When the latest step began: nothing it did can have used a position older than this and be right. */
  stepStartedAt: number;
}

const mapEval = <T>(page: Page, fn: string): Promise<T> =>
  page.evaluate(`(() => { const map = document.querySelector(".map-container")._flightMap; ${fn} })()`);

export async function startHarness(page: Page, testInfo: TestInfo): Promise<Harness> {
  const world = new World();
  const pageErrors: string[] = [];
  const feed: LiveFeedState = { lastBbox: null };
  let stepNo = 0;
  const h: Harness = {
    world,
    pageErrors,
    restarts: 0,
    stepStartedAt: Date.now(),
    async step(name, fn) {
      stepNo++;
      h.stepStartedAt = Date.now();
      if (fn) await fn();
      // The health check waits for the state it asserts (expect.poll), so no
      // fixed sleep precedes the assertion any more; the settle below only
      // paces the screenshot, which is taken after the check.
      await checkHealth(page, h, name);
      await settle(page);
      const file = testInfo.outputPath(`${String(stepNo).padStart(2, "0")}-${name.replace(/[^a-z0-9]+/gi, "-").toLowerCase()}.png`);
      await page.screenshot({ path: file });
      await testInfo.attach(`step ${stepNo}: ${name}`, { path: file, contentType: "image/png" });
    },
  };

  page.on("pageerror", (e) => pageErrors.push(e.message));
  await routeBasemap(page);
  await routeApi(page, { world, h, feed });
  await routeLiveFeed(page, world, feed);
  return h;
}

/** The last /live viewport the app reported: the WebSocket pushes what is inside it and just past its edge. */
interface LiveFeedState {
  lastBbox: Bbox | null;
}

async function routeBasemap(page: Page): Promise<void> {
  await page.route("https://tiles.openfreemap.org/planet", (r) =>
    r.fulfill({ json: OPENFREEMAP_TILEJSON }),
  );
  await page.route(/tiles\.openfreemap\.org\/(t|fonts)\//, (r) => r.fulfill({ body: Buffer.alloc(0), contentType: "application/x-protobuf" }));
  await page.route(/tile\.openstreetmap\.org/, (r) => r.abort());
}

// ---- REST ----

interface ApiState {
  world: World;
  h: Harness;
  feed: LiveFeedState;
}

/** A response to fulfil, or null to let the request through. */
type ApiReply = { body: unknown; status?: number } | null;
type ApiHandler = (u: URL, now: number, s: ApiState) => ApiReply;

const ok = (body: unknown): ApiReply => ({ body });
const NOT_FOUND: ApiReply = { body: null, status: 404 };
const AGENTS_ACTIVE = { active: true, secondsRemaining: 300 };

const bboxOf = (u: URL): Bbox | null =>
  u.searchParams.has("latMin")
    ? { latMin: +u.searchParams.get("latMin")!, latMax: +u.searchParams.get("latMax")!, lonMin: +u.searchParams.get("lonMin")!, lonMax: +u.searchParams.get("lonMax")! }
    : null;

/** The marker fields of an aircraft's current position, as /live and the overview serve them. */
function markerOf(world: World, a: SimAircraft, now: number): LiveMarker {
  const p = world.flightPosition(a, now);
  return { icao24: p.icao24, callsign: p.callsign, observedAt: p.observedAt, latitude: p.latitude, longitude: p.longitude, headingDeg: p.headingDeg };
}

/** /live/clusters and /live/overview: the server's own bucketing (clusters at the mean position of their aircraft). */
function liveBuckets(u: URL, now: number, { world }: ApiState): ApiReply {
  const b = bboxOf(u)!;
  const g = Math.min(40, Math.max(0.5, +(u.searchParams.get("gridDeg") ?? 2)));
  const inView = world.aircraft.filter((a) => world.inBounds(a, b, now)).map((a) => markerOf(world, a, now));
  if (u.pathname.endsWith("/overview")) return ok({ planes: onePerCell(inView, g), clusters: [] });
  return ok(clusterMockFleet(inView, g));
}

function liveInView(u: URL, now: number, { world, feed }: ApiState): ApiReply {
  const b = bboxOf(u);
  if (b) feed.lastBbox = b;
  return ok(world.aircraft.filter((a) => !b || world.inBounds(a, b, now)).map((a) => markerOf(world, a, now)));
}

function flightSearch(u: URL, now: number, { world }: ApiState): ApiReply {
  const airport = u.searchParams.get("airport")?.trim();
  const q = u.searchParams.get("q")?.trim().toUpperCase();
  let hits: SimAircraft[] = [];
  if (airport) hits = world.searchByAirport(airport);
  else if (q) hits = world.aircraft.filter((a) => a.callsign.startsWith(q));
  hits = [...hits].sort((x, y) => x.callsign.localeCompare(y.callsign)).slice(0, 8);
  return ok(hits.map((a) => ({ ...world.flightPosition(a, now), flightStatus: world.flightStatus(now), ...world.route(a) })));
}

const API_BY_PATH: Record<string, ApiHandler> = {
  "/api/geo": () => ok({ ...TEST_HOME, precision: "city" }),
  "/api/flights/live/count": (_u, _now, { world }) => ok(world.aircraft.length),
  "/api/flights/live/clusters": liveBuckets,
  "/api/flights/live/overview": liveBuckets,
  "/api/flights/live": liveInView,
  "/api/flights/search": flightSearch,
  "/api/schedule/search": () => ok([]), // the simulated world has no Swedavia boards
  "/api/airports/info": (u, _now, { world }) => {
    const info = world.airportInfo(u.searchParams.get("code") ?? "");
    return info ? ok(info) : NOT_FOUND;
  },
  "/api/airports/flights": (u, now, { world }) => {
    const flights = world.airportFlights(u.searchParams.get("code") ?? "", now);
    return flights ? ok(flights) : NOT_FOUND;
  },
  "/api/agents/status": () => ok(AGENTS_ACTIVE),
  "/api/agents/restart": (_u, _now, { h }) => {
    h.restarts++;
    return ok(AGENTS_ACTIVE);
  },
};

/** Per-aircraft endpoints, keyed by the icao24 in the path. */
const API_BY_AIRCRAFT: [RegExp, (a: SimAircraft | undefined, now: number, world: World) => ApiReply][] = [
  [/^\/api\/flights\/([0-9a-f]+)\/live$/, (a, now, world) => (a ? ok(world.flightPosition(a, now)) : NOT_FOUND)],
  [/^\/api\/flights\/([0-9a-f]+)\/history$/, (a, now, world) => ok(a ? world.history(a, now) : [])],
  [/^\/api\/aircraft\/([0-9a-f]+)$/, (a, now, world) => (a ? ok(world.dossier(a, now)) : NOT_FOUND)],
];

function apiReply(u: URL, now: number, s: ApiState): ApiReply {
  const byPath = API_BY_PATH[u.pathname];
  if (byPath) return byPath(u, now, s);
  for (const [re, reply] of API_BY_AIRCRAFT) {
    const m = u.pathname.match(re);
    if (m) return reply(s.world.get(m[1]), now, s.world);
  }
  return null;
}

/** Every REST endpoint the app calls, served from the World at the moment of the request. */
async function routeApi(page: Page, s: ApiState): Promise<void> {
  await page.route(/\/api\//, async (route) => {
    const reply = apiReply(new URL(route.request().url()), Date.now(), s);
    if (!reply) return route.continue();
    return route.fulfill({ status: reply.status ?? 200, json: reply.body });
  });
}

// ---- live feed ----

/** The server's own feed area: the view plus 10 km (backend ViewportService.feedArea). */
function feedArea(b: Bbox): Bbox {
  const lat = 10 / 111.32;
  const lon = lat / Math.cos((Math.max(Math.abs(b.latMin), Math.abs(b.latMax)) * Math.PI) / 180);
  return { latMin: b.latMin - lat, latMax: b.latMax + lat, lonMin: b.lonMin - lon, lonMax: b.lonMax + lon };
}

async function routeLiveFeed(page: Page, world: World, feed: LiveFeedState): Promise<void> {
  await page.routeWebSocket(/\/ws\/live/, (ws) => {
    const timer = setInterval(() => {
      const bbox = feed.lastBbox;
      if (!bbox) return;
      const now = Date.now();
      const area = feedArea(bbox);
      for (const a of world.aircraft) if (world.inBounds(a, area, now)) ws.send(JSON.stringify(world.flightPosition(a, now)));
      ws.send(JSON.stringify({ type: "ping" }));
    }, WS_PUSH_INTERVAL_MS);
    ws.onClose(() => clearInterval(timer));
  });
}

// ---- map helpers (all user-like where it's practical) ----

export async function map<T>(page: Page, body: string): Promise<T> {
  return mapEval<T>(page, body);
}

/** Lets animations, the 250ms viewport debounce, the request and a render finish. */
export async function settle(page: Page): Promise<void> {
  await page.waitForTimeout(1_200);
}

/**
 * Zooms `levels` whole levels with the mouse wheel: two 100 px notches a
 * level (see WHEEL_ZOOM_RATE in map/map.ts).
 *
 * Waits for the map first: before data-ready (main.ts) the container can
 * still be un-sized, and `boundingBox()` then returns null — the #106 run's
 * failure was `Cannot read properties of null` right here.
 */
export async function wheelZoom(page: Page, levels: number, at?: { x: number; y: number }): Promise<void> {
  await waitForMapReady(page);
  const box = (await page.locator(".map-container").boundingBox())!;
  await page.mouse.move(at?.x ?? box.x + box.width / 2, at?.y ?? box.y + box.height / 2);
  for (let i = 0; i < Math.abs(levels) * 2; i++) {
    await page.mouse.wheel(0, levels > 0 ? -100 : 100);
    await page.waitForTimeout(450); // a pause between notches, so each is its own wheel gesture of exactly half a level
  }
}

export async function drag(page: Page, dx: number, dy: number): Promise<void> {
  await waitForMapReady(page);
  const box = (await page.locator(".map-container").boundingBox())!;
  const x = box.x + box.width * 0.6;
  const y = box.y + box.height / 2;
  await page.mouse.move(x, y);
  await page.mouse.down();
  for (let i = 1; i <= 10; i++) await page.mouse.move(x + (dx * i) / 10, y + (dy * i) / 10);
  await page.mouse.up();
}

/** Jumps the view — the stand-in for "pan a few hundred km", which is fifty drags by hand. */
export async function jumpTo(page: Page, lat: number, lon: number, zoom: number): Promise<void> {
  await mapEval(page, `map.setView([${lat}, ${lon}], ${zoom}); return null;`);
}

export async function zoomLevel(page: Page): Promise<number> {
  return mapEval(page, "return map.getZoom();");
}

export async function centre(page: Page): Promise<{ lat: number; lon: number }> {
  return mapEval(page, "const c = map.getCenter(); return { lat: c.lat, lon: c.lon };");
}

/** Every plane drawn on screen (the map's plane layers, map/planes.ts): its callsign and where it's drawn. */
export async function planeMarkers(page: Page): Promise<{ icao24: string; callsign: string; lat: number; lon: number; x: number; y: number }[]> {
  return mapEval(
    page,
    `const rect = map.getContainer().getBoundingClientRect();
     return map.renderedPlanes()
       .filter((p) => map.contains(p.lat, p.lon))
       .map((p) => ({ icao24: p.icao24, callsign: p.callsign, lat: p.lat, lon: p.lon, x: p.x + rect.x, y: p.y + rect.y }));`,
  );
}

/** Waits until planes are drawn on screen. */
export async function waitForPlanes(page: Page): Promise<void> {
  await expect.poll(async () => (await planeMarkers(page)).length, { timeout: 10_000, message: "planes drawn" }).toBeGreaterThan(0);
}

/** The selected aircraft's trail is on screen: the GL line layer has rendered features in view (map/route.ts). */
export async function routeDrawn(page: Page): Promise<boolean> {
  return mapEval(page, `return map.gl.getLayer("flight-route-line") != null && map.gl.queryRenderedFeatures({ layers: ["flight-route-line"] }).length > 0;`);
}

/** The on-screen size of the trail, px: the bounding box of its vertices that fall inside the map. */
export async function routeExtentPx(page: Page): Promise<{ width: number; height: number }> {
  return page.evaluate(`(async () => {
    const map = document.querySelector(".map-container")._flightMap;
    const data = await map.gl.getSource("flight-route").getData();
    const size = map.getSize();
    const coords = (data.features || []).flatMap((f) => (f.geometry && f.geometry.coordinates) || []);
    const pts = coords.map(([lon, lat]) => map.project(lat, lon)).filter((p) => p.x >= 0 && p.y >= 0 && p.x <= size.x && p.y <= size.y);
    if (pts.length === 0) return { width: 0, height: 0 };
    const xs = pts.map((p) => p.x), ys = pts.map((p) => p.y);
    return { width: Math.max(...xs) - Math.min(...xs), height: Math.max(...ys) - Math.min(...ys) };
  })()`);
}

/**
 * Whether a click at the plane's centre would select it: the map's own hit
 * test picks it (not a neighbour), and no panel sits on top of the map there.
 */
async function clickable(page: Page, m: { icao24: string; x: number; y: number }): Promise<boolean> {
  return mapEval(
    page,
    `const rect = map.getContainer().getBoundingClientRect();
     const x = ${m.x}, y = ${m.y};
     if (document.elementFromPoint(x, y) !== map.gl.getCanvas()) return false;
     return map.hitAt({ x: x - rect.x, y: y - rect.y })?.id === "plane:${m.icao24}";`,
  );
}

/** Clicks the plane labelled `callsign`, like a user would. */
export async function clickPlane(page: Page, callsign: string): Promise<void> {
  const m = (await planeMarkers(page)).find((p) => p.callsign === callsign);
  expect(m, `${callsign} is not drawn`).toBeTruthy();
  expect(await clickable(page, m!), `${callsign} is covered by something else`).toBe(true);
  await page.mouse.click(m!.x, m!.y);
}

/** A plane on screen that isn't covered by another one, to click. */
export async function pickVisiblePlane(page: Page, near?: { lat: number; lon: number }): Promise<string> {
  const markers = (await planeMarkers(page)).filter((m) => m.callsign);
  expect(markers.length, "no plane markers on screen to pick from").toBeGreaterThan(0);
  const sorted = near ? markers.sort((a, b) => Math.hypot(a.lat - near.lat, a.lon - near.lon) - Math.hypot(b.lat - near.lat, b.lon - near.lon)) : markers;
  for (const m of sorted) if (await clickable(page, m)) return m.callsign;
  throw new Error("every plane marker on screen is covered by something else");
}

/** Clicks the airport with this IATA code (its dot), like a user would. */
export async function clickAirport(page: Page, code: string): Promise<void> {
  const ap = await mapEval<{ x: number; y: number } | null>(
    page,
    `const rect = map.getContainer().getBoundingClientRect();
     const a = map.renderedAirports().find((a) => a.code === ${JSON.stringify(code)});
     return a ? { x: a.x + rect.x, y: a.y + rect.y } : null;`,
  );
  expect(ap, `airport ${code} is not drawn`).toBeTruthy();
  await page.mouse.click(ap!.x, ap!.y);
}

// ---- health ----

async function landFraction(page: Page): Promise<number> {
  await waitForMapReady(page);
  const box = (await page.locator(".map-container").boundingBox())!;
  const png = await page.screenshot({ clip: { x: box.x + box.width * 0.55, y: box.y + box.height * 0.15, width: box.width * 0.3, height: box.height * 0.7 } });
  return page.evaluate(
    async ({ b64, rgb }) => {
      const img = new Image();
      img.src = `data:image/png;base64,${b64}`;
      await img.decode();
      const c = document.createElement("canvas");
      c.width = img.width;
      c.height = img.height;
      const ctx = c.getContext("2d")!;
      ctx.drawImage(img, 0, 0);
      const d = ctx.getImageData(0, 0, c.width, c.height).data;
      let hit = 0;
      for (let i = 0; i < d.length; i += 4) {
        if ([0, 1, 2].every((k) => Math.abs(d[i + k] - rgb[k]) < 40)) hit++;
      }
      return hit / (d.length / 4);
    },
    { b64: png.toString("base64"), rgb: LAND_RGB },
  );
}

/**
 * After every step:
 *  - the basemap is actually drawn (cyberpunk land colour fills most of a
 *    sampled region, not a blank or black canvas);
 *  - every plane marker on screen is where that aircraft really is, give or
 *    take one live-update cycle;
 *  - no uncaught page errors.
 */
export async function checkHealth(page: Page, h: Harness, step: string): Promise<void> {
  const theme = await page.evaluate(() => document.documentElement.dataset.theme ?? "default");
  if (theme === "cyberpunk") {
    const frac = await landFraction(page);
    expect(frac, `[${step}] basemap not rendered: only ${(frac * 100).toFixed(0)}% of the sampled area is land colour`).toBeGreaterThan(0.35);
    // A dead MapLibre worker still paints the background colour (it shipped
    // to production once looking exactly like that), so also require every
    // tile in view to have finished processing.
    await expect
      .poll(() => mapEval<string>(page, `
          const gl = map.gl;
          if (!gl.isStyleLoaded()) return "style not loaded";
          return gl.areTilesLoaded() ? "ok" : "tiles still loading";`), { message: `[${step}] basemap tiles`, timeout: 5_000 })
      .toBe("ok");
  }

  // Wait for the state this asserts instead of sampling once after a fixed
  // sleep: the world moves in real time, so on a busy runner a marker can
  // still be showing its previous push when the step is read. The poll
  // retries until every drawn marker is back inside tolerance (it reads
  // renderedPlanes() each time) and reports what it last saw if it expires.
  await expect
    .poll(
      async () => {
        const zoomedOut = (await mapEval<number>(page, "return map.getZoom();")) < OVERVIEW_ZOOM_BELOW;
        const tolerance = zoomedOut ? SPEED_DEG_PER_S * OVERVIEW_MAX_LAG_S : POSITION_TOLERANCE_DEG;
        const now = Date.now();
        const wrong: string[] = [];
        for (const m of await planeMarkers(page)) {
          const a = h.world.byCallsign(m.callsign);
          if (!a) {
            wrong.push(`${m.callsign}: not an aircraft in the world`);
            continue;
          }
          const truth = h.world.positionAt(a, now);
          const off = Math.hypot(m.lat - truth.lat, m.lon - truth.lon);
          if (off > tolerance) wrong.push(`${m.callsign} drawn ${off.toFixed(4)}° from its true position (${(off / SPEED_DEG_PER_S).toFixed(0)}s stale)`);
        }
        return wrong;
      },
      { message: `[${step}] plane markers not at their true positions`, timeout: 10_000, intervals: [250] },
    )
    .toEqual([]);
  expect(h.pageErrors, `[${step}] page errors`).toEqual([]);
}

/** How far `c` is from the nearest place `a` truly was between two moments (it flies a straight line). */
function offTrack(world: World, a: SimAircraft, c: { lat: number; lon: number }, fromMs: number, toMs: number): number {
  const p = world.positionAt(a, fromMs);
  const q = world.positionAt(a, toMs);
  const dLat = q.lat - p.lat;
  const dLon = q.lon - p.lon;
  const len2 = dLat * dLat + dLon * dLon;
  const along = len2 === 0 ? 0 : ((c.lat - p.lat) * dLat + (c.lon - p.lon) * dLon) / len2;
  const t = Math.max(0, Math.min(1, along));
  return Math.hypot(c.lat - (p.lat + t * dLat), c.lon - (p.lon + t * dLon));
}

/**
 * The selected aircraft: panel open for it, and the map centred where it truly
 * was when the latest step selected it, or since.
 *
 * The map flies to a selection once and then stays put (createFollowSelected),
 * while the plane flies on. Measured against where the plane is *now*, a step
 * that took longer than the tolerance (its checks and screenshot, on a busy
 * machine) could never pass, however long this polled. A position from before
 * the step is still an error: that is the stale jump these journeys look for.
 */
export async function expectCentredOn(page: Page, h: Harness, callsign: string, step: string): Promise<void> {
  const a = h.world.byCallsign(callsign)!;
  await expect(page.locator(".details-panel-meta")).toContainText(`ICAO24 ${a.icao24.toUpperCase()}`);
  await expect
    .poll(async () => offTrack(h.world, a, await centre(page), h.stepStartedAt, Date.now()), {
      message: `[${step}] map not centred on ${callsign}'s true position (tolerance ${POSITION_TOLERANCE_DEG}°)`,
      timeout: 10_000,
      intervals: [250],
    })
    .toBeLessThan(POSITION_TOLERANCE_DEG);
}
