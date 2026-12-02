import { expect, test, type Page, type Request } from "@playwright/test";
import { mockFlightApi, waitForMapReady } from "./helpers";

// The sign-in sync core (src/profile.ts, section9-hq #261 step 6a). main.ts
// does not call initProfile() yet (step 7 does), so these drive the module
// directly on a blank page of the dev server, with /api/profile mocked.

const ROUTES_KEY = "flighttracker:favoriteRoutes";
const AIRCRAFT_KEY = "flighttracker:favoriteAircraft";
const WATCHED_KEY = "flighttracker:watchedFlights";
const MERGED_KEY = "flighttracker:profileMerged";

const LOCAL_AIRCRAFT = { icao24: "4aad15", registration: "SE-ABC", callsign: "SAS123" };
const SERVER_AIRCRAFT = { icao24: "4ca7b5", registration: "EI-DEF", callsign: "RYR1" };
const LOCAL_WATCHED = { flightNumber: "SK528", date: "2026-12-01", airport: "ARN", label: "LHR → ARN" };
const ROUTE = {
  origin: "ESSA",
  originName: "Stockholm Arlanda",
  originIata: "ARN",
  destination: "ESNQ",
  destinationName: "Kiruna",
  destinationIata: "KRN",
};

/** Requests to /api/profile/** and /api/auth/** the page made. */
function profileRequests(page: Page): Request[] {
  const seen: Request[] = [];
  page.on("request", (r) => {
    const path = new URL(r.url()).pathname;
    if (path.startsWith("/api/profile") || path.startsWith("/api/auth")) seen.push(r);
  });
  return seen;
}

/** A blank same-origin page with src/profile.ts, favorites.ts and watchlist.ts on window.__t. */
async function openModules(page: Page, storage: Record<string, unknown> = {}): Promise<void> {
  await page.route("**/profile-test", (route) => route.fulfill({ contentType: "text/html", body: "<!doctype html><title>t</title>" }));
  await page.goto("/profile-test");
  await page.evaluate((entries) => {
    for (const [k, v] of Object.entries(entries)) localStorage.setItem(k, typeof v === "string" ? v : JSON.stringify(v));
  }, storage);
  await page.addScriptTag({
    type: "module",
    content: `
      import * as profile from "/src/profile.ts";
      import * as favorites from "/src/favorites.ts";
      import * as watchlist from "/src/watchlist.ts";
      window.__t = { profile, favorites, watchlist };`,
  });
  await page.waitForFunction(() => "__t" in window);
}

function initProfile(page: Page): Promise<boolean> {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return page.evaluate(() => (window as any).__t.profile.initProfile());
}

function stored(page: Page, key: string): Promise<unknown> {
  return page.evaluate((k) => {
    const raw = localStorage.getItem(k);
    return raw === null ? null : JSON.parse(raw);
  }, key);
}

test("signed out: the app makes no profile request", async ({ page }) => {
  const seen = profileRequests(page);
  await mockFlightApi(page);
  await page.goto("/");
  await waitForMapReady(page);
  // Asserting that something did not happen: a short fixed wait is the right tool.
  await page.waitForTimeout(500);
  expect(seen.map((r) => r.url())).toEqual([]);
});

for (const status of [401, 404, 503]) {
  test(`GET /api/profile ${status}: signed out, local lists untouched, toggles stay local`, async ({ page }) => {
    const seen = profileRequests(page);
    await page.route("**/api/profile**", (route) => route.fulfill({ status }));
    await openModules(page, { [AIRCRAFT_KEY]: [LOCAL_AIRCRAFT], [MERGED_KEY]: "1" });

    expect(await initProfile(page)).toBe(false);
    expect(seen.map((r) => `${r.method()} ${new URL(r.url()).pathname}`)).toEqual(["GET /api/profile"]);
    expect(await stored(page, AIRCRAFT_KEY)).toEqual([LOCAL_AIRCRAFT]);
    // A 401 means "no session": the next sign-in merges again.
    expect(await stored(page, MERGED_KEY)).toBe(status === 401 ? null : 1);

    await page.evaluate((r) => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const { favorites } = (window as any).__t;
      favorites.toggleFavoriteRoute(favorites.loadFavoriteRoutes(), r);
    }, ROUTE);
    await page.waitForTimeout(200);
    expect(seen).toHaveLength(1);
    expect(await stored(page, ROUTES_KEY)).toEqual([ROUTE]);
  });
}

test("first sign-in: the local lists are union-merged with the profile", async ({ page }) => {
  const seen = profileRequests(page);
  let mergeBody: unknown = null;
  await page.route("**/api/profile", (route) =>
    route.fulfill({ json: { provider: "google", favorites: [{ kind: "aircraft", itemKey: SERVER_AIRCRAFT.icao24, data: SERVER_AIRCRAFT }], watched: [] } }),
  );
  await page.route("**/api/profile/merge", (route) => {
    mergeBody = route.request().postDataJSON();
    return route.fulfill({
      json: {
        provider: "google",
        favorites: [
          { kind: "aircraft", itemKey: SERVER_AIRCRAFT.icao24, data: SERVER_AIRCRAFT },
          { kind: "aircraft", itemKey: LOCAL_AIRCRAFT.icao24, data: LOCAL_AIRCRAFT },
        ],
        watched: [{ flightNumber: "SK528", flightDate: "2026-12-01", airport: "ARN", label: "LHR → ARN" }],
      },
    });
  });
  await page.context().addCookies([{ name: "XSRF-TOKEN", value: "tok-1", url: "http://localhost:5174" }]);
  await openModules(page, { [AIRCRAFT_KEY]: [LOCAL_AIRCRAFT], [WATCHED_KEY]: [LOCAL_WATCHED] });

  expect(await initProfile(page)).toBe(true);
  expect(mergeBody).toEqual({
    favorites: [{ kind: "aircraft", itemKey: "4aad15", data: LOCAL_AIRCRAFT }],
    watched: [{ flightNumber: "SK528", flightDate: "2026-12-01", airport: "ARN", label: "LHR → ARN" }],
  });
  const merge = seen.find((r) => r.method() === "POST")!;
  expect(merge.headers()["x-xsrf-token"]).toBe("tok-1");
  expect(await stored(page, AIRCRAFT_KEY)).toEqual([SERVER_AIRCRAFT, LOCAL_AIRCRAFT]);
  expect(await stored(page, WATCHED_KEY)).toEqual([LOCAL_WATCHED]);
  expect(await stored(page, MERGED_KEY)).toBe(1);

  // Already merged: the next load adopts the server's lists and merges nothing.
  expect(await initProfile(page)).toBe(true);
  expect(seen.filter((r) => r.method() === "POST")).toHaveLength(1);
  expect(await stored(page, AIRCRAFT_KEY)).toEqual([SERVER_AIRCRAFT]);
});

test("merge endpoint missing (404): signed out, nothing changed", async ({ page }) => {
  await page.route("**/api/profile", (route) => route.fulfill({ json: { provider: "google", favorites: [], watched: [] } }));
  await page.route("**/api/profile/merge", (route) => route.fulfill({ status: 404 }));
  await openModules(page, { [AIRCRAFT_KEY]: [LOCAL_AIRCRAFT] });

  expect(await initProfile(page)).toBe(false);
  expect(await stored(page, AIRCRAFT_KEY)).toEqual([LOCAL_AIRCRAFT]);
  expect(await stored(page, MERGED_KEY)).toBeNull();
});

test("signed in: adds and removes are written through with the CSRF header", async ({ page }) => {
  const writes: { method: string; url: string; token: string | undefined; body: unknown }[] = [];
  await page.route("**/api/profile", (route) => route.fulfill({ json: { provider: "github", favorites: [], watched: [] } }));
  await page.route(/\/api\/profile\/(favorite|watched)/, (route) => {
    const r = route.request();
    const u = new URL(r.url());
    writes.push({ method: r.method(), url: u.pathname + u.search, token: r.headers()["x-xsrf-token"], body: r.postDataJSON() });
    return route.fulfill({ status: r.method() === "PUT" ? 200 : 204 });
  });
  await page.context().addCookies([{ name: "XSRF-TOKEN", value: "tok-2", url: "http://localhost:5174" }]);
  await openModules(page, { [MERGED_KEY]: "1" });
  expect(await initProfile(page)).toBe(true);

  await page.evaluate(
    ({ route, aircraft, watched }) => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const { favorites, watchlist } = (window as any).__t;
      favorites.toggleFavoriteRoute(favorites.loadFavoriteRoutes(), route);
      favorites.toggleFavoriteAircraft(favorites.loadFavoriteAircraft(), aircraft);
      watchlist.saveWatched([watched]);
      favorites.toggleFavoriteAircraft(favorites.loadFavoriteAircraft(), aircraft);
      watchlist.saveWatched([]);
    },
    { route: ROUTE, aircraft: LOCAL_AIRCRAFT, watched: LOCAL_WATCHED },
  );

  await expect.poll(() => writes.length).toBe(5);
  // The writes are fire-and-forget, so compare them in a fixed order, not arrival order.
  const sortKey = (w: (typeof writes)[number]) => w.method + w.url + JSON.stringify(w.body);
  const byOrder = [...writes].sort((a, b) => sortKey(a).localeCompare(sortKey(b)));
  expect(byOrder).toEqual([
    { method: "DELETE", url: "/api/profile/favorite?kind=aircraft&itemKey=4aad15", token: "tok-2", body: null },
    { method: "DELETE", url: "/api/profile/watched?flightNumber=SK528&flightDate=2026-12-01&airport=ARN", token: "tok-2", body: null },
    { method: "PUT", url: "/api/profile/favorite", token: "tok-2", body: { kind: "aircraft", itemKey: "4aad15", data: LOCAL_AIRCRAFT } },
    { method: "PUT", url: "/api/profile/favorite", token: "tok-2", body: { kind: "route", itemKey: "ESNQ|ESSA", data: ROUTE } },
    {
      method: "PUT",
      url: "/api/profile/watched",
      token: "tok-2",
      body: { flightNumber: "SK528", flightDate: "2026-12-01", airport: "ARN", label: "LHR → ARN" },
    },
  ]);
  // localStorage stays the cache.
  expect(await stored(page, ROUTES_KEY)).toEqual([ROUTE]);
  expect(await stored(page, AIRCRAFT_KEY)).toEqual([]);
});

test("a write answered 401 switches to signed out", async ({ page }) => {
  let writes = 0;
  await page.route("**/api/profile", (route) => route.fulfill({ json: { provider: "google", favorites: [], watched: [] } }));
  await page.route("**/api/profile/favorite**", (route) => {
    writes++;
    return route.fulfill({ status: 401 });
  });
  await openModules(page, { [MERGED_KEY]: "1" });
  expect(await initProfile(page)).toBe(true);

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  await page.evaluate((a) => (window as any).__t.favorites.toggleFavoriteAircraft([], a), LOCAL_AIRCRAFT);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  await expect.poll(() => page.evaluate(() => (window as any).__t.profile.isSignedIn())).toBe(false);
  expect(await stored(page, MERGED_KEY)).toBeNull();
  // Signed out now: the next change stays local.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  await page.evaluate(() => (window as any).__t.favorites.toggleFavoriteAircraft([], { icao24: "abc123", registration: null, callsign: null }));
  await page.waitForTimeout(200);
  expect(writes).toBe(1);
  expect(await stored(page, AIRCRAFT_KEY)).toEqual([{ icao24: "abc123", registration: null, callsign: null }]);
});
