import { expect, type Locator, type Page, type Route } from "@playwright/test";
import { OPENFREEMAP_TILEJSON } from "./fixtures/basemap";
import type { FavoriteAircraft, FavoriteRoute } from "../src/favorites";
import type { WatchedFlight } from "../src/watchlist";
import type { FlightStatus } from "../src/types/flight";
import type { FlightMap, RenderedAirport, RenderedPlane, RenderedUserLocation, RenderedWatchedAirport } from "../src/map/map";
import liveFixture from "./fixtures/live.json" with { type: "json" };
import history4aad15 from "./fixtures/history-4aad15.json" with { type: "json" };
import history4d00d9 from "./fixtures/history-4d00d9.json" with { type: "json" };

export const LIVE_FIXTURE = liveFixture as FlightPositionFixture[];

export const HISTORIES: Record<string, FlightPositionFixture[]> = {
  "4aad15": history4aad15 as FlightPositionFixture[],
  "4d00d9": history4d00d9 as FlightPositionFixture[],
};

export interface FlightPositionFixture {
  id: number;
  icao24: string;
  callsign: string | null;
  observedAt: string;
  latitude: number;
  longitude: number;
  altitudeM: number | null;
  velocityMs: number | null;
  headingDeg: number | null;
  verticalRateMs: number | null;
  onGround: boolean;
  agentSource: string;
}

/**
 * Where the mocked visitor is (Stockholm), where the fixtures and the simulated
 * worlds are. Without a location the app opens on London.
 */
export const TEST_HOME = { lat: 59.33, lon: 18.06 };

/** One aggregated grid cell, matching backend ClusterPoint — see clustering.spec.ts. */
export interface ClusterPointFixture {
  lat: number;
  lon: number;
  count: number;
}

/**
 * Intercepts every network call FlightMap makes and serves fixture data
 * captured once from the real API (see tests/fixtures/) — no docker-compose
 * stack, no live backend, fully deterministic. `historyDelayMs` lets a
 * specific aircraft's /history response be held up artificially, which is
 * how the selection-race regression test (marker-position.spec.ts)
 * reproduces "select A, then B before A's history resolves" on demand.
 * `clusters` lets a test supply real cluster data instead of the default
 * empty response — see clustering.spec.ts, which needs a populated cell to
 * assert against.
 */
export async function mockFlightApi(
  page: Page,
  opts?: { historyDelayMs?: Record<string, number>; clusters?: ClusterPointFixture[]; overviewPlanes?: unknown[]; geo?: { lat: number; lon: number } | null; activeCount?: number; seenCount?: number; realTiles?: boolean },
) {
  // Basemap: an empty tileset (style and fonts load, every tile is blank), so
  // the MapLibre basemap draws only its background: fast and identical on
  // every run, with no real tile server involved. `realTiles` leaves the
  // network alone for tests that are about the basemap itself (and a test's
  // own later page.route for these URLs still wins).
  if (!opts?.realTiles) await stubBasemapTiles(page);
  await page.route("**/api/flights/live/clusters*", (route: Route) => route.fulfill({ json: opts?.clusters ?? [] }));
  // The worldwide active-aircraft count behind the cyberpunk chip.
  await page.route("**/api/flights/live/count*", (route: Route) =>
    route.fulfill({ json: route.request().url().includes("active=true") ? (opts?.activeCount ?? 0) : (opts?.seenCount ?? 0) }),
  );
  // The visitor's approximate location: TEST_HOME unless a test supplies another, or null for none (204).
  const geo = opts?.geo === undefined ? TEST_HOME : opts.geo;
  await page.route("**/api/geo", (route: Route) => (geo ? route.fulfill({ json: { ...geo, precision: "city" } }) : route.fulfill({ status: 204 })));
  // The zoomed-out fetch: top active aircraft (none by default) plus the same clusters.
  await page.route("**/api/flights/live/overview*", (route: Route) =>
    route.fulfill({ json: { planes: opts?.overviewPlanes ?? [], clusters: opts?.clusters ?? [] } }),
  );
  await page.route("**/api/flights/live*", (route: Route) => route.fulfill({ json: LIVE_FIXTURE }));

  // FlightMap's dedicated priority poll for the selected aircraft (see
  // fetchFlightLive/FlightController.liveOne) — distinct from the plain
  // "**/api/flights/live*" mock above, which never matches this (an
  // icao24 path segment sits between "flights/" and "live" here).
  await page.route("**/api/flights/*/live*", (route: Route) => {
    const url = new URL(route.request().url());
    const icao24 = url.pathname.split("/")[3];
    const match = LIVE_FIXTURE.find((p) => p.icao24 === icao24);
    return match ? route.fulfill({ json: match }) : route.fulfill({ status: 404, json: null });
  });

  await page.route("**/api/flights/*/history*", async (route: Route) => {
    const url = new URL(route.request().url());
    const icao24 = url.pathname.split("/")[3];
    const delay = opts?.historyDelayMs?.[icao24] ?? 0;
    if (delay > 0) await new Promise((resolve) => setTimeout(resolve, delay));
    await route.fulfill({ json: HISTORIES[icao24] ?? [] });
  });

  // FlightSearch's two modes (see FlightController.search): `q` filters
  // LIVE_FIXTURE by callsign prefix, same rule the server applies; `airport`
  // can't be matched against this fixture (it carries no route/airport
  // data) so any non-empty value just returns a single fixed hit — enough
  // to exercise "type, get a result, select it" without needing that data.
  const withStatus = (p: (typeof LIVE_FIXTURE)[number]) => ({ ...p, flightStatus: flightStatusOf(p.onGround ? "ON_GROUND" : "LIVE", p.observedAt) });
  await page.route("**/api/flights/search*", (route: Route) => {
    const url = new URL(route.request().url());
    const q = url.searchParams.get("q")?.trim();
    const airport = url.searchParams.get("airport")?.trim();
    if (airport) {
      return route.fulfill({ json: LIVE_FIXTURE.filter((p) => p.icao24 === "4aad15").map(withStatus) });
    }
    if (q) {
      return route.fulfill({ json: LIVE_FIXTURE.filter((p) => p.callsign?.startsWith(q)).map(withStatus) });
    }
    return route.fulfill({ json: [] });
  });

  // The schedule (Swedavia boards): no rows unless a test registers its own route,
  // so a flight-number search lists only the live callsign hits above.
  await page.route("**/api/schedule/search*", (route: Route) => route.fulfill({ json: [] }));
  // Schedule details: no data (204) unless a test registers its own route.
  await page.route("**/api/schedule/details*", (route: Route) => route.fulfill({ status: 204 }));

  // The coverage-gap status (fetchFlightStatus): unknown aircraft (404) unless a test registers its own route.
  await page.route("**/api/flights/*/status", (route: Route) => route.fulfill({ status: 404, json: null }));

  // The open airport's details and flights: unknown (404) unless a test registers its own route.
  await page.route(/\/api\/airports\/(info|flights)\b/, (route: Route) => route.fulfill({ status: 404, json: null }));
  // The airport box's own airport row: none unless a test serves one.
  await page.route("**/api/airports/search*", (route: Route) => route.fulfill({ json: [] }));

  await page.route("**/api/aircraft/*", (route: Route) => route.fulfill({ status: 404, json: null }));
  await page.route("**/api/agents/status", (route: Route) => route.fulfill({ json: { active: false, secondsRemaining: 0 } }));
  // The window is closed (above), so page load reopens it. Unmocked, this went
  // to the dev server's proxy and logged a connection error on every test.
  await page.route("**/api/agents/restart", (route: Route) => route.fulfill({ json: { active: true, secondsRemaining: 300 } }));
  // Sign-in is off: nothing about it shows, and favourites and watched flights
  // are kept in the browser, unless the test calls mockSignIn (before or after this).
  await routeProviders(page);

  // Accept the WebSocket connection so subscribeLiveFeed doesn't error, but
  // never send anything — these tests exercise the REST paths (initial
  // /live paint, /history on selection, the reconcile fetch), not the live
  // push feed.
  await page.routeWebSocket("**/ws/live", () => {});
}

// Finds the map adapter, in-page: map/map.ts's createMap stashes it on its
// own container element the moment it's created (`container._flightMap`),
// scoped to `.map-container` so it can never accidentally match an
// unrelated element. Injected as a string (see withMap below) so it runs
// inside the page, not this Node process.
const FIND_MAP_SNIPPET = `
  function __findFlightMap() {
    const el = document.querySelector(".map-container");
    const map = el && el._flightMap;
    if (!map) throw new Error("map not found (.map-container has no _flightMap)");
    return map;
  }
`;

/**
 * Runs `fn(map, ...args)` inside the page against the live map adapter
 * (FlightMap: app zoom units, [lat, lon] positions, container pixels).
 * `fn` is serialized via toString() and reconstructed in-page — it must be
 * self-contained (only reference `map` and `args`, never variables closed
 * over from the Node-side test file, which don't survive that
 * serialization) and `args` must be JSON-serializable.
 */
export async function withMap<T, A extends unknown[]>(page: Page, fn: (map: FlightMap, ...args: A) => T, ...args: A): Promise<Awaited<T>> {
  return page.evaluate(
    ({ snippet, fnStr, args }) => {
      // eslint-disable-next-line no-eval
      const findMap = eval(`(function() { ${snippet}; return __findFlightMap(); })`);
      const map = findMap();
      // eslint-disable-next-line no-eval
      const action = eval(`(${fnStr})`);
      return action(map, ...args);
    },
    { snippet: FIND_MAP_SNIPPET, fnStr: fn.toString(), args },
  ) as Promise<Awaited<T>>;
}

/**
 * The expected on-*page* pixel position for a lat/lon, matching what
 * Playwright's boundingBox() returns for elements (viewport-relative).
 * map.project() alone isn't that — it's relative to the map container's
 * own top-left, which can sit below other chrome, so comparing it directly
 * against a marker's boundingBox() would be off by that offset. Adding the
 * container's own page rect here, in-page, converts it to the same
 * coordinate space in one step.
 */
export async function getMapLatLngToContainerPoint(page: Page, lat: number, lon: number): Promise<{ x: number; y: number }> {
  return withMap(
    page,
    (map, lat: number, lon: number) => {
      const pt = map.project(lat, lon);
      const rect = map.getContainer().getBoundingClientRect();
      return { x: pt.x + rect.x, y: pt.y + rect.y };
    },
    lat,
    lon,
  );
}

/**
 * Waits until the app has chosen its opening view and made its first viewport
 * request (main.ts sets data-ready on the map container). Drive the map only
 * after this: before it, the opening view can still move the map, and its
 * request lands on top of the test's own.
 */
export async function waitForMapReady(page: Page, timeout = 10_000): Promise<void> {
  await page.waitForSelector('.map-container[data-ready="true"]', { timeout });
}

/**
 * Records the page's requests whose URL matches `match`: `sent` as they go
 * out, `landed` once answered, failed or aborted. `settled()` waits until all
 * have landed and none has followed for `quietMs`. Register before page.goto.
 */
export function trackRequests(page: Page, match: RegExp): { sent: string[]; landed: string[]; settled(quietMs?: number): Promise<void> } {
  const sent: string[] = [];
  const landed: string[] = [];
  page.on("request", (r) => {
    if (match.test(r.url())) sent.push(r.url());
  });
  for (const event of ["requestfinished", "requestfailed"] as const) {
    page.on(event, (r) => {
      if (match.test(r.url())) landed.push(r.url());
    });
  }
  return {
    sent,
    landed,
    async settled(quietMs = 800) {
      await expect
        .poll(
          async () => {
            const n = sent.length;
            await page.waitForTimeout(quietMs);
            return sent.length === n && landed.length === n;
          },
          { timeout: 15_000, message: "requests settled" },
        )
        .toBe(true);
    },
  };
}

/** The centre longitude of a bbox request: which view it was for. */
export function requestCentreLon(url: string): number {
  const q = new URL(url).searchParams;
  return (Number(q.get("lonMin")) + Number(q.get("lonMax"))) / 2;
}

/** The zoom level an overview request is for, from its width: a viewport-wide bbox (snapped outwards a little) at 256 px per 360° at zoom 0. */
export function overviewLevel(page: Page, url: string): number {
  const q = new URL(url).searchParams;
  return Math.round(Math.log2(((page.viewportSize()!.width / 256) * 360) / (Number(q.get("lonMax")) - Number(q.get("lonMin")))));
}

/**
 * Stops the page's clock before it loads: its timers then run only when the
 * test moves time on (page.clock.runFor). For behaviour bounded by the app's
 * own timeouts, which a busy machine could hit before a mocked response is
 * handled. Animation frames stop too, so nothing renders; jumps (setView,
 * jumpTo) still apply.
 */
export async function freezeClock(page: Page): Promise<void> {
  await page.clock.install();
  // A little ahead: the clock runs until this lands, and it can't jump back.
  await page.clock.pauseAt(Date.now() + 5_000);
}

/**
 * Starts the page's clock 20 minutes after LIVE_FIXTURE was captured: its
 * reports are stale, but not from hours ago, when the dossier drops most of its
 * values (dossierFormat.ts isLongSilent). Time flows as usual. Call it before goto.
 */
export async function clockAtFixtures(page: Page): Promise<void> {
  const captured = Math.max(...LIVE_FIXTURE.map((p) => Date.parse(p.observedAt)));
  await page.clock.install({ time: captured + 20 * 60_000 });
}

/**
 * An element's box once it has stopped changing: two reads 100 ms apart that
 * agree. A panel that is re-rendering reads null for a moment, and one that is
 * still animating reads a box that is about to change.
 */
export async function settledBox(locator: Locator, timeout = 5_000): Promise<{ x: number; y: number; width: number; height: number }> {
  let prev: Awaited<ReturnType<Locator["boundingBox"]>> = null;
  let box: Awaited<ReturnType<Locator["boundingBox"]>> = null;
  const same = (a: NonNullable<typeof box>, b: NonNullable<typeof box>) =>
    Math.abs(a.x - b.x) < 0.5 && Math.abs(a.y - b.y) < 0.5 && Math.abs(a.width - b.width) < 0.5 && Math.abs(a.height - b.height) < 0.5;
  await expect
    .poll(
      async () => {
        prev = box;
        box = await locator.boundingBox();
        return prev != null && box != null && same(prev, box);
      },
      { timeout, intervals: [100], message: "element box settled" },
    )
    .toBe(true);
  return box!;
}

export async function setMapView(page: Page, lat: number, lon: number, zoom: number): Promise<void> {
  await withMap(
    page,
    (map, lat: number, lon: number, zoom: number) => {
      map.setView([lat, lon], zoom);
    },
    lat,
    lon,
    zoom,
  );
}

/** A plane as drawn, in page pixels (the space boundingBox() and page.mouse use). */
export type PagePlane = RenderedPlane;

/**
 * Every plane the map's plane layers drew in view (map/planes.ts), with x/y
 * in page pixels: what a user sees, not what the app holds in memory.
 */
export async function renderedPlanes(page: Page): Promise<PagePlane[]> {
  return readDrawn(page, (map) => {
    const rect = map.getContainer().getBoundingClientRect();
    return map.renderedPlanes().map((p) => ({ ...p, x: p.x + rect.x, y: p.y + rect.y }));
  });
}

/**
 * The values `main.ts`'s renderAircraftLayer last handed the declutter picker
 * (map/declutter.ts) and the widening it left in force: the app's own call-site
 * wiring, so a spec can assert it without re-deriving it from the helpers (the
 * mistake that let a reverted call site pass). `null` until the first render.
 */
export async function declutterSpacing(page: Page): Promise<{ box: number; key: string; spacing: number } | null> {
  return withMap(page, (map) => map.declutterSpacing);
}

/**
 * Reads what the map drew (`fn` as for withMap), once the map has its
 * container's size. On a phone the sheet opening or closing resizes it, and
 * the map follows a moment late: a position read before that is out of date
 * by the time it is clicked. Size and positions come from one call, because
 * on a busy machine every extra one is slow. After 2 s it reads anyway: under
 * freezeClock the map may never catch up.
 *
 * MapLibre's feature query can throw while a source update is half applied
 * ("feature index out of bounds"): ask again a moment later.
 */
async function readDrawn<T>(page: Page, fn: (map: FlightMap) => T): Promise<T> {
  const giveUp = Date.now() + 2_000;
  for (let throws = 0; ; ) {
    try {
      const read = await withMap(
        page,
        (map, fnStr, evenIfResizing) => {
          const box = map.getContainer();
          const canvas = map.gl.getCanvas();
          const fits = Math.abs(canvas.clientHeight - box.clientHeight) <= 1 && Math.abs(canvas.clientWidth - box.clientWidth) <= 1;
          // eslint-disable-next-line no-eval
          return fits || evenIfResizing ? { drawn: eval(`(${fnStr})`)(map) as unknown } : null;
        },
        fn.toString(),
        Date.now() >= giveUp,
      );
      if (read) return read.drawn as T;
    } catch (e) {
      if (++throws >= 5 || !String(e).includes("feature index out of bounds")) throw e;
    }
    await page.waitForTimeout(50);
  }
}

/**
 * icao24s in the plane layer's data, read from its source rather than from
 * what was drawn: a sign that a response has been applied that works while
 * freezeClock holds the animation frames (nothing renders then).
 */
export async function planeLayerIds(page: Page): Promise<string[]> {
  return withMap(page, (map) => {
    const source = map.gl.getSource("planes") as unknown as { serialize(): { data?: { features?: { properties?: { id?: string } }[] } } } | undefined;
    return (source?.serialize().data?.features ?? []).map((f) => f.properties?.id ?? "");
  });
}

/** Every airport the airport layer drew in view (ui/defaultAirports.ts), x/y in page pixels. */
/**
 * The drawn planes' coordinates as the plane source holds them (map/planes.ts),
 * icao24 included. Where planeLayerIds reads the ids, this reads where each one
 * sits - including a position the glide has moved it to, which lives in the
 * source data rather than only in a rendered frame (so it is readable while the
 * clock, and with it the render loop, are frozen).
 */
export async function planeLayerPositions(page: Page): Promise<{ icao24: string; lat: number; lon: number }[]> {
  return withMap(page, (map) => {
    const source = map.gl.getSource("planes") as
      | { serialize(): { data?: { features?: { properties?: { id?: string }; geometry?: { coordinates?: [number, number] } }[] } } }
      | undefined;
    return (source?.serialize().data?.features ?? []).map((f) => ({
      icao24: f.properties?.id ?? "",
      lat: f.geometry?.coordinates?.[1] ?? Number.NaN,
      lon: f.geometry?.coordinates?.[0] ?? Number.NaN,
    }));
  });
}

export async function renderedAirports(page: Page): Promise<RenderedAirport[]> {
  return readDrawn(page, (map) => {
    const rect = map.getContainer().getBoundingClientRect();
    return map.renderedAirports().map((a) => ({ ...a, x: a.x + rect.x, y: a.y + rect.y }));
  });
}

/** Every watched, not-yet-airborne flight's origin airport the map drew (ui/watchedAirports.ts), x/y in page pixels. */
export async function renderedWatchedAirports(page: Page): Promise<RenderedWatchedAirport[]> {
  return readDrawn(page, (map) => {
    const rect = map.getContainer().getBoundingClientRect();
    return map.renderedWatchedAirports().map((a) => ({ ...a, x: a.x + rect.x, y: a.y + rect.y }));
  });
}

/** What the mocked server knows about a page's profile (mockSignIn), keyed like the app's own item keys. */
export interface MockProfile {
  signedIn: boolean;
  /** The account's tag. Another one, with other lists, is another person signing in. */
  account: string;
  /** The sign-in providers the server offers; none is sign-in switched off. */
  offered: string[];
  /** The server is failing: providers and profile answer 503. */
  down: boolean;
  favorites: Map<string, { kind: string; itemKey: string; data: unknown }>;
  watched: Map<string, { flightNumber: string; flightDate: string; airport: string; label: string | null }>;
}

const profiles = new WeakMap<Page, MockProfile>();

/** GET /api/auth/providers: off, unless mockSignIn has switched sign-in on for this page. */
async function routeProviders(page: Page): Promise<void> {
  await page.route("**/api/auth/providers", (route: Route) => {
    const profile = profiles.get(page);
    if (profile?.down) return route.fulfill({ status: 503 });
    return route.fulfill({ json: profile?.offered.length ? { enabled: true, providers: profile.offered } : { enabled: false } });
  });
}

/** Lists in the shape the app stores them (src/favorites.ts, src/watchlist.ts). */
export interface ProfileLists {
  aircraft?: FavoriteAircraft[];
  routes?: FavoriteRoute[];
  watched?: WatchedFlight[];
}

const watchedItem = (w: WatchedFlight) => ({ flightNumber: w.flightNumber, flightDate: w.date, airport: w.airport, label: w.label });

/**
 * Sign-in switched on, with the profile API mocked over lists it really keeps,
 * so they survive a reload as they do on the server. By default the visitor is
 * signed in and has been here before: the session is known and `lists` are
 * cached in the browser. Signed out (`signedIn: false`), `lists` are what the
 * browser saved while sign-in was off. Call before page.goto; calling it
 * again adds lists.
 */
export async function mockSignIn(page: Page, lists: ProfileLists = {}, signedIn = true): Promise<MockProfile> {
  const known = profiles.get(page);
  const profile: MockProfile = known ?? { signedIn, account: "tag-a", offered: ["google", "github"], down: false, favorites: new Map(), watched: new Map() };
  const addFavorite = (f: { kind: string; itemKey: string; data: unknown }) => profile.favorites.set(`${f.kind}|${f.itemKey}`, f);
  const addWatched = (w: ReturnType<typeof watchedItem>) => profile.watched.set(`${w.flightNumber}|${w.flightDate}|${w.airport}`, w);
  if (signedIn) {
    for (const a of lists.aircraft ?? []) addFavorite({ kind: "aircraft", itemKey: a.icao24, data: a });
    for (const r of lists.routes ?? []) addFavorite({ kind: "route", itemKey: [r.origin, r.destination].sort().join("|"), data: r });
    for (const w of lists.watched ?? []) addWatched(watchedItem(w));
  }
  const stored: Record<string, string> = {};
  if (signedIn) Object.assign(stored, { "flighttracker:profileSession": "google", "flighttracker:profileAccount": "tag-a", "flighttracker:signInOffered": "google,github" });
  if (lists.aircraft) stored["flighttracker:favoriteAircraft"] = JSON.stringify(lists.aircraft);
  if (lists.routes) stored["flighttracker:favoriteRoutes"] = JSON.stringify(lists.routes);
  if (lists.watched) stored["flighttracker:watchedFlights"] = JSON.stringify(lists.watched);
  await page.addInitScript((entries: Record<string, string>) => {
    try {
      for (const [key, value] of Object.entries(entries)) {
        // The first load only: after it the app owns them.
        if (sessionStorage.getItem(`seeded:${key}`)) continue;
        sessionStorage.setItem(`seeded:${key}`, "1");
        localStorage.setItem(key, value);
      }
    } catch {
      // best-effort, like the app
    }
  }, stored);
  if (known) return profile;

  profiles.set(page, profile);
  await routeProviders(page);
  const snapshot = () => ({ provider: "google", account: profile.account, favorites: [...profile.favorites.values()], watched: [...profile.watched.values()] });
  await page.route(/\/api\/(profile|auth\/logout)/, (route: Route) => {
    if (profile.down) return route.fulfill({ status: 503 });
    if (!profile.signedIn) return route.fulfill({ status: 401 });
    const request = route.request();
    const method = request.method();
    const { pathname, searchParams: q } = new URL(request.url());
    const meantFor = request.headers()["x-profile-account"];
    if (meantFor && meantFor !== profile.account) return route.fulfill({ status: 412 });
    if (pathname === "/api/auth/logout" || (pathname === "/api/profile" && method === "DELETE")) {
      profile.signedIn = false;
      return route.fulfill({ status: 204 });
    }
    if (pathname === "/api/profile/merge") {
      const body = request.postDataJSON();
      body.favorites.forEach(addFavorite);
      body.watched.forEach(addWatched);
    } else if (pathname === "/api/profile/favorite") {
      if (method === "PUT") addFavorite(request.postDataJSON());
      else profile.favorites.delete(`${q.get("kind")}|${q.get("itemKey")}`);
      return route.fulfill({ status: method === "PUT" ? 200 : 204 });
    } else if (pathname === "/api/profile/watched") {
      if (method === "PUT") addWatched(request.postDataJSON());
      else profile.watched.delete(`${q.get("flightNumber")}|${q.get("flightDate")}|${q.get("airport")}`);
      return route.fulfill({ status: method === "PUT" ? 200 : 204 });
    }
    return route.fulfill({ json: snapshot() });
  });
  return profile;
}

/** Signed in, with these flights watched. Call before page.goto. */
export async function seedWatched(page: Page, watched: WatchedFlight[]): Promise<void> {
  await mockSignIn(page, { watched });
}

/**
 * Searches the panel's flight-number field (Enter submits) and returns the
 * hit for `name`; the search panel must already be showing (on a phone, open
 * it with `.flight-search-fab` first). A live plane's hit is its callsign.
 */
export async function searchFlight(page: Page, query: string, name = query): Promise<Locator> {
  const input = page.getByRole("textbox", { name: "Flight number" });
  await input.fill(query);
  await input.press("Enter");
  const hit = page.locator(".flight-search-hit", { has: page.locator(".flight-search-name", { hasText: name }) }).first();
  await hit.waitFor();
  return hit;
}

/** Waits until at least `min` planes are drawn. */
export async function waitForPlanes(page: Page, min = 1, timeout = 10_000): Promise<void> {
  await expect.poll(async () => (await renderedPlanes(page)).length, { timeout, message: "planes drawn" }).toBeGreaterThanOrEqual(min);
}

/** Clicks the page at (x, y) once nothing (the boot screen) can intercept it. */
async function clickAt(page: Page, x: number, y: number): Promise<void> {
  await page.locator(".boot-screen:not(.boot-screen--hidden)").waitFor({ state: "detached", timeout: 15_000 });
  await page.mouse.click(x, y);
}

/** What the server says a flight is doing in this tracking state (FlightStates.java decides it from more than that). */
export function flightStatusOf(state: string, lastHeardAt: string, airport: string | null = null): FlightStatus {
  const states: Record<string, FlightStatus["state"]> = { LIVE: "IN_AIR", COVERAGE_LOST: "QUIET", ON_GROUND: "ON_GROUND" };
  return { state: states[state] ?? "LANDED", airport, lastHeardAt };
}

/** A drawn plane, looked up afresh on every call (it moves, and a selection flies the map to it). */
export interface PlaneTarget {
  icao24: string;
  /** Its icon box as drawn, page pixels. */
  boundingBox(): Promise<{ x: number; y: number; width: number; height: number } | null>;
  /** Clicks its centre, like a user would. */
  click(): Promise<void>;
}

export function planeTarget(page: Page, icao24: string): PlaneTarget {
  const find = async () => (await renderedPlanes(page)).find((p) => p.icao24 === icao24) ?? null;
  return {
    icao24,
    async boundingBox() {
      const p = await find();
      return p ? { x: p.x - p.size / 2, y: p.y - p.size / 2, width: p.size, height: p.size } : null;
    },
    async click() {
      const p = await find();
      if (!p) throw new Error(`plane ${icao24} is not drawn`);
      await clickAt(page, p.x, p.y);
    },
  };
}

/**
 * Fixture live data packs 30 real aircraft into a small area, so more than
 * one plane is typically on screen at once. This finds the drawn plane
 * closest to a given aircraft's true projected position.
 */
export async function findMarkerNear(page: Page, lat: number, lon: number): Promise<PlaneTarget> {
  const expected = await getMapLatLngToContainerPoint(page, lat, lon);
  let best: PagePlane | null = null;
  for (const p of await renderedPlanes(page)) {
    if (!best || Math.hypot(p.x - expected.x, p.y - expected.y) < Math.hypot(best.x - expected.x, best.y - expected.y)) best = p;
  }
  if (!best) throw new Error(`No plane drawn near (${lat}, ${lon})`);
  return planeTarget(page, best.icao24);
}

/** Clicks the drawn airport with this code (its dot), like a user would. */
export async function clickAirport(page: Page, code: string): Promise<void> {
  const ap = (await renderedAirports(page)).find((a) => a.code === code);
  if (!ap) throw new Error(`airport ${code} is not drawn`);
  await clickAt(page, ap.x, ap.y);
}

/**
 * The selected aircraft's trail as drawn, [lat, lon] per vertex in path order
 * (map/route.ts): the solid runs' splined vertices and, where the feed had a
 * gap, the gap segment's own endpoints, all flattened start to tip.
 */
export async function getRouteVertices(page: Page): Promise<{ lat: number; lon: number }[]> {
  return withMap(page, async (map) => {
    const source = map.gl.getSource("flight-route") as
      | { getData(): Promise<{ features?: { geometry?: { coordinates: [number, number][] } }[] }> }
      | undefined;
    if (!source) return [];
    const data = await source.getData();
    return (data.features ?? []).flatMap((f) => (f.geometry?.coordinates ?? []).map(([lon, lat]) => ({ lat, lon })));
  });
}

/** The trail as the route layer split it for drawing: solid runs and gap segments (map/route.ts). */
export async function renderedRoute(page: Page): Promise<RenderedRoute> {
  return withMap(page, (map) => map.renderedRoute());
}

/**
 * A map layer's paint as the map holds it, to check what a layer was actually
 * drawn with (e.g. the trail line is solid: no line-dasharray on it).
 */
export async function layerPaint(page: Page, id: string): Promise<Record<string, unknown>> {
  return withMap(
    page,
    (map, id: string) => {
      const layer = (map.gl.getStyle().layers ?? []).find((l) => l.id === id) as { paint?: Record<string, unknown> } | undefined;
      return { ...(layer?.paint ?? {}) };
    },
    id,
  );
}

/** The coverage-gap cone as drawn: the outer ring of each polygon in the uncertainty source, [lat, lon] per vertex (map/uncertainty.ts). */
export async function getUncertaintyRings(page: Page): Promise<{ lat: number; lon: number }[][]> {
  return withMap(page, async (map) => {
    const source = map.gl.getSource("flight-uncertainty") as
      | { getData(): Promise<{ features: { geometry: { coordinates: [number, number][][] } }[] }> }
      | undefined;
    if (!source) return [];
    const data = await source.getData();
    return data.features.map((f) => f.geometry.coordinates[0].map(([lon, lat]) => ({ lat, lon })));
  });
}

/** The trail's vertices in page pixels (the space boundingBox() uses). */
export async function getRoutePathScreenPoints(page: Page): Promise<{ x: number; y: number }[]> {
  const vertices = await getRouteVertices(page);
  return withMap(
    page,
    (map, vertices: { lat: number; lon: number }[]) => {
      const rect = map.getContainer().getBoundingClientRect();
      return vertices.map((v) => {
        const pt = map.project(v.lat, v.lon);
        return { x: pt.x + rect.x, y: pt.y + rect.y };
      });
    },
    vertices,
  );
}

/** The camera as the app sees it (app zoom units): centre lat/lon and zoom. */
export async function mapCentre(page: Page): Promise<{ lat: number; lon: number; zoom: number }> {
  return withMap(page, (map) => {
    const c = map.getCenter();
    return { lat: c.lat, lon: c.lon, zoom: map.getZoom() };
  });
}

/** The "you are here" dot the user-location layer drew (map/userLocation.ts), x/y in page pixels; null when no dot is drawn. */
export async function renderedUserLocation(page: Page): Promise<RenderedUserLocation | null> {
  return readDrawn(page, (map) => {
    const dot = map.renderedUserLocation();
    if (!dot) return null;
    const rect = map.getContainer().getBoundingClientRect();
    return { ...dot, x: dot.x + rect.x, y: dot.y + rect.y };
  });
}

/**
 * Taps the control-stack "go to my location" button (ui/locate.ts), like a
 * user — waits for the boot screen to clear first, so the tap cannot land on
 * it (see clickAt).
 */
export async function clickLocate(page: Page): Promise<void> {
  await page.locator(".boot-screen:not(.boot-screen--hidden)").waitFor({ state: "detached", timeout: 15_000 });
  await page.locator(".map-locate-button").click();
}

/** The visible locate failure toast's text (ui/locate.ts), or null when none is shown. */
export async function locateToastText(page: Page): Promise<string | null> {
  const toast = page.locator(".locate-toast");
  if ((await toast.count()) === 0) return null;
  if (!(await toast.isVisible())) return null;
  return (await toast.textContent())?.trim() ?? null;
}

/** Serves OpenFreeMap's tileset as empty: the basemap draws its background colour and nothing else. */
export async function stubBasemapTiles(page: Page) {
  await page.route("https://tiles.openfreemap.org/planet", (r) =>
    r.fulfill({ json: OPENFREEMAP_TILEJSON }),
  );
  await page.route(/tiles\.openfreemap\.org\/(t|fonts)\//, (r) => r.fulfill({ body: Buffer.alloc(0), contentType: "application/x-protobuf" }));
}

/**
 * Serves a dense synthetic fleet of `n` planes in a 0.5 deg box around
 * `centre`, all of them inside a z10 viewport, so one render pass sees the
 * whole set — what the 2000-plane perf case measures. The app's own
 * `?mockPlanes=N` spreads its fleet world-wide, so only a fraction of it
 * lands in a zoomed-in view and it cannot stand in for this.
 */
export async function mockDenseFleet(page: Page, n: number, centre = { lat: 51.5074, lon: -0.1278 }): Promise<void> {
  const now = new Date().toISOString();
  const side = Math.ceil(Math.sqrt(n));
  const planes = Array.from({ length: n }, (_, i) => ({
    id: i,
    icao24: i.toString(16).padStart(6, "0"),
    callsign: `PRF${String(i).padStart(4, "0")}`,
    observedAt: now,
    // A grid rather than random: every size is a superset of the smaller ones,
    // so two runs compare like with like.
    latitude: centre.lat - 0.25 + (0.5 * Math.floor(i / side)) / Math.max(1, side - 1),
    longitude: centre.lon - 0.25 + (0.5 * (i % side)) / Math.max(1, side - 1),
    altitudeM: 10_000,
    velocityMs: 230,
    headingDeg: (i * 37) % 360,
    verticalRateMs: 0,
    onGround: false,
    agentSource: "perf",
  }));
  await page.route("**/api/flights/live/count*", (r) => r.fulfill({ json: n }));
  await page.route("**/api/flights/live/overview*", (r) => r.fulfill({ json: { planes, clusters: [] } }));
  await page.route("**/api/flights/live/clusters*", (r) => r.fulfill({ json: [] }));
  await page.route(/\/api\/flights\/live(\?|$)/, (r) => {
    const q = new URL(r.request().url()).searchParams;
    if (!q.has("latMin")) return r.fulfill({ json: planes });
    const latMin = Number(q.get("latMin"));
    const latMax = Number(q.get("latMax"));
    const lonMin = Number(q.get("lonMin"));
    const lonMax = Number(q.get("lonMax"));
    return r.fulfill({ json: planes.filter((p) => p.latitude >= latMin && p.latitude <= latMax && p.longitude >= lonMin && p.longitude <= lonMax) });
  });
  await page.route("**/api/flights/*/live", (r) => {
    const icao24 = new URL(r.request().url()).pathname.split("/")[3];
    const p = planes.find((x) => x.icao24 === icao24);
    return p ? r.fulfill({ json: p }) : r.fulfill({ status: 404, json: null });
  });
  await page.route("**/api/flights/*/history*", (r) => r.fulfill({ json: [] }));
  await page.route("**/api/aircraft/*", (r) => r.fulfill({ status: 404, json: null }));
  await page.route("**/api/geo", (r) => r.fulfill({ json: { ...TEST_HOME, precision: "city" } }));
  await page.route("**/api/agents/status", (r) => r.fulfill({ json: { active: true, secondsRemaining: 300 } }));
  await page.route("**/api/agents/restart", (r) => r.fulfill({ json: { active: true, secondsRemaining: 300 } }));
  await page.route("**/api/auth/providers", (r) => r.fulfill({ json: { enabled: false } }));
  // Positions never change: every /live response carries the same fleet, so a
  // render with no viewport change must re-send nothing.
  await page.routeWebSocket("**/ws/live", () => {});
}
