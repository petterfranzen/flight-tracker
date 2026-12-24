import { expect, test, type Page, type Request } from "@playwright/test";
import { mockFlightApi, waitForMapReady } from "./helpers";

// The sign-in sync core (src/profile.ts, section9-hq #261 steps 6a and 6b).
// These drive the module directly on a blank page of the dev server, with
// /api/profile mocked. The UI (step 7) is profile-menu.spec.ts.

const ROUTES_KEY = "flighttracker:favoriteRoutes";
const AIRCRAFT_KEY = "flighttracker:favoriteAircraft";
const WATCHED_KEY = "flighttracker:watchedFlights";
const MERGED_KEY = "flighttracker:profileMerged";
const QUEUE_KEY = "flighttracker:profileQueue";
const LEFT_KEY = "flighttracker:profileLeft";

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

test("flag off: the app asks GET /api/auth/providers and nothing else", async ({ page }) => {
  const seen = profileRequests(page);
  await mockFlightApi(page); // answers {"enabled":false}, as production does with the flag off
  await page.goto("/");
  await waitForMapReady(page);
  await expect.poll(() => seen.length).toBe(1);
  // Asserting that something did not happen: a short fixed wait is the right tool.
  await page.waitForTimeout(500);
  expect(seen.map((r) => `${r.method()} ${new URL(r.url()).pathname}`)).toEqual(["GET /api/auth/providers"]);
});

for (const status of [401, 404, 503]) {
  test(`GET /api/profile ${status}: signed out${status === 401 ? ", the account's lists gone" : ", lists untouched"}`, async ({ page }) => {
    const seen = profileRequests(page);
    await page.route("**/api/profile**", (route) => route.fulfill({ status }));
    await openModules(page, { [AIRCRAFT_KEY]: [LOCAL_AIRCRAFT], [MERGED_KEY]: "1" });

    expect(await initProfile(page)).toBe(false);
    expect(seen.map((r) => `${r.method()} ${new URL(r.url()).pathname}`)).toEqual(["GET /api/profile"]);
    // Merged before, so the lists here are the account's: they go with its session.
    expect(await stored(page, AIRCRAFT_KEY)).toEqual(status === 401 ? [] : [LOCAL_AIRCRAFT]);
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

test("GET /api/profile 401 before any merge: this browser's own lists stay for the first sign-in", async ({ page }) => {
  await page.route("**/api/profile", (route) => route.fulfill({ status: 401 }));
  await openModules(page, { [AIRCRAFT_KEY]: [LOCAL_AIRCRAFT] });
  expect(await initProfile(page)).toBe(false);
  expect(await stored(page, AIRCRAFT_KEY)).toEqual([LOCAL_AIRCRAFT]);
});

test("the merge failing (503) keeps the session and the lists, and merges again next time", async ({ page }) => {
  let status = 503;
  await page.route("**/api/profile", (route) => route.fulfill({ json: { provider: "google", favorites: [], watched: [] } }));
  await page.route("**/api/profile/merge", (route) => route.fulfill({ status, json: { favorites: route.request().postDataJSON().favorites, watched: [] } }));
  await openModules(page, { [AIRCRAFT_KEY]: [LOCAL_AIRCRAFT] });
  expect(await initProfile(page)).toBe(true);
  expect(await stored(page, AIRCRAFT_KEY)).toEqual([LOCAL_AIRCRAFT]);
  expect(await stored(page, MERGED_KEY)).toBeNull();
  status = 200;
  expect(await initProfile(page)).toBe(true);
  expect(await stored(page, AIRCRAFT_KEY)).toEqual([LOCAL_AIRCRAFT]);
  expect(await stored(page, MERGED_KEY)).toBe(1);
});

test("first sign-in: the local lists are union-merged with the profile", async ({ page, baseURL }) => {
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
  await page.context().addCookies([{ name: "XSRF-TOKEN", value: "tok-1", url: baseURL! }]);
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

test("signed in: adds and removes are written through in order, coalesced, with the CSRF header", async ({ page, baseURL }) => {
  const writes: { method: string; url: string; token: string | undefined; body: unknown }[] = [];
  await page.route("**/api/profile", (route) => route.fulfill({ json: { provider: "github", favorites: [], watched: [] } }));
  await page.route(/\/api\/profile\/(favorite|watched)/, (route) => {
    const r = route.request();
    const u = new URL(r.url());
    writes.push({ method: r.method(), url: u.pathname + u.search, token: r.headers()["x-xsrf-token"], body: r.postDataJSON() });
    return route.fulfill({ status: r.method() === "PUT" ? 200 : 204 });
  });
  await page.context().addCookies([{ name: "XSRF-TOKEN", value: "tok-2", url: baseURL! }]);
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

  // The writes go out one at a time through the queue: the route PUT is in
  // flight while the rest are queued, and the aircraft and watched adds are
  // coalesced into the removes that followed them.
  await expect.poll(() => writes.length).toBe(3);
  expect(writes).toEqual([
    { method: "PUT", url: "/api/profile/favorite", token: "tok-2", body: { kind: "route", itemKey: "ESNQ|ESSA", data: ROUTE } },
    { method: "DELETE", url: "/api/profile/favorite?kind=aircraft&itemKey=4aad15", token: "tok-2", body: null },
    { method: "DELETE", url: "/api/profile/watched?flightNumber=SK528&flightDate=2026-12-01&airport=ARN", token: "tok-2", body: null },
  ]);
  expect(await stored(page, QUEUE_KEY)).toBeNull();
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

// Step 6b: the offline queue, and a refused merge.

/**
 * Signed in (already merged) with every write recorded and answered by
 * `answer`. Routes still answer while the context is offline, so the mock
 * fails writes itself while `net.offline` is set; `setOffline` sets both.
 */
async function signedIn(page: Page, answer: (method: string) => number, storage: Record<string, unknown> = {}) {
  const writes: string[] = [];
  const net = { offline: false };
  await page.route("**/api/profile", (route) => route.fulfill({ json: { provider: "google", favorites: [], watched: [] } }));
  await page.route(/\/api\/profile\/(favorite|watched)/, (route) => {
    if (net.offline) return route.abort("internetdisconnected");
    const r = route.request();
    const u = new URL(r.url());
    writes.push(`${r.method()} ${u.pathname}${u.search}`);
    return route.fulfill({ status: answer(r.method()) });
  });
  await openModules(page, { [MERGED_KEY]: "1", ...storage });
  expect(await initProfile(page)).toBe(true);
  const setOffline = async (offline: boolean) => {
    net.offline = offline;
    await page.context().setOffline(offline); // fires the page's offline/online event
  };
  return { writes, setOffline };
}

function toggleAircraft(page: Page, aircraft: object): Promise<void> {
  return page.evaluate((a) => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { favorites } = (window as any).__t;
    favorites.toggleFavoriteAircraft(favorites.loadFavoriteAircraft(), a);
  }, aircraft);
}

function toggleRoute(page: Page): Promise<void> {
  return page.evaluate((r) => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { favorites } = (window as any).__t;
    favorites.toggleFavoriteRoute(favorites.loadFavoriteRoutes(), r);
  }, ROUTE);
}

/** The queued writes as "METHOD url". */
async function queued(page: Page): Promise<string[]> {
  const queue = ((await stored(page, QUEUE_KEY)) ?? []) as { method: string; url: string }[];
  return queue.map((w) => `${w.method} ${w.url}`);
}

/** A favourite PUT (its body says which one; the URL is the same). */
const FAVORITE_PUT = "PUT /api/profile/favorite";
const AIRCRAFT_DELETE = "DELETE /api/profile/favorite?kind=aircraft&itemKey=4aad15";

test("offline: writes are queued, coalesced per item, and replayed in order when back online", async ({ page }) => {
  const { writes, setOffline } = await signedIn(page, (m) => (m === "PUT" ? 200 : 204));
  await setOffline(true);

  await toggleAircraft(page, LOCAL_AIRCRAFT); // add
  await expect.poll(() => queued(page)).toEqual([FAVORITE_PUT]);
  await toggleRoute(page); // add
  await toggleAircraft(page, LOCAL_AIRCRAFT); // remove: replaces the queued add
  await expect.poll(() => queued(page)).toEqual([FAVORITE_PUT, AIRCRAFT_DELETE]); // the route add, then the aircraft remove
  expect(writes).toEqual([]);
  // localStorage stays the cache the UI reads.
  expect(await stored(page, ROUTES_KEY)).toEqual([ROUTE]);
  expect(await stored(page, AIRCRAFT_KEY)).toEqual([]);

  await setOffline(false);
  await expect.poll(() => writes).toEqual([FAVORITE_PUT, AIRCRAFT_DELETE]); // the route add, then the aircraft remove
  await expect.poll(() => stored(page, QUEUE_KEY)).toBeNull();
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  expect(await page.evaluate(() => (window as any).__t.profile.isSignedIn())).toBe(true);
});

test("a 5xx keeps the write queued; the next initProfile replays it", async ({ page }) => {
  let status = 503;
  const { writes } = await signedIn(page, () => status);
  await toggleAircraft(page, LOCAL_AIRCRAFT);
  await expect.poll(() => writes).toEqual([FAVORITE_PUT]);
  await expect.poll(() => queued(page)).toEqual([FAVORITE_PUT]);

  status = 200;
  expect(await initProfile(page)).toBe(true);
  await expect.poll(() => writes).toEqual([FAVORITE_PUT, FAVORITE_PUT]);
  await expect.poll(() => stored(page, QUEUE_KEY)).toBeNull();
});

test("a 4xx other than 401 or 429 drops that op and sends the next", async ({ page }) => {
  const warnings: string[] = [];
  page.on("console", (m) => {
    if (m.type() === "warning") warnings.push(m.text());
  });
  const { writes } = await signedIn(page, (m) => (m === "PUT" ? 422 : 204), {
    [QUEUE_KEY]: [
      { item: "favorite|aircraft|4aad15", method: "PUT", url: "/api/profile/favorite", body: { kind: "aircraft", itemKey: "4aad15", data: LOCAL_AIRCRAFT }, id: "a" },
      { item: "favorite|route|ESNQ|ESSA", method: "DELETE", url: "/api/profile/favorite?kind=route&itemKey=ESNQ%7CESSA", id: "b" },
    ],
  });
  // Replayed by initProfile: the PUT is refused and dropped, the DELETE still goes.
  await expect.poll(() => writes).toEqual([FAVORITE_PUT, "DELETE /api/profile/favorite?kind=route&itemKey=ESNQ%7CESSA"]);
  await expect.poll(() => stored(page, QUEUE_KEY)).toBeNull();
  expect(warnings.filter((w) => w.includes("422"))).toHaveLength(1);
});

test("a 401 while replaying signs out and clears the queue", async ({ page }) => {
  const { writes, setOffline } = await signedIn(page, () => 401);
  await setOffline(true);
  await toggleAircraft(page, LOCAL_AIRCRAFT);
  await toggleRoute(page);
  await expect.poll(() => queued(page)).toEqual([FAVORITE_PUT, FAVORITE_PUT]);

  await setOffline(false);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  await expect.poll(() => page.evaluate(() => (window as any).__t.profile.isSignedIn())).toBe(false);
  expect(await stored(page, QUEUE_KEY)).toBeNull();
  expect(await stored(page, MERGED_KEY)).toBeNull();
  expect(writes).toEqual([FAVORITE_PUT]); // the 401 ends the replay
  // The unsent adds are set aside, not left among the lists the next sign-in merges.
  expect(await stored(page, ROUTES_KEY)).toEqual([]);
  expect(await stored(page, AIRCRAFT_KEY)).toEqual([]);
  expect(await stored(page, LEFT_KEY)).toMatchObject({ favorites: [{ itemKey: "4aad15" }, { itemKey: "ESNQ|ESSA" }] });
});

test("a 429 keeps the write queued and sends nothing for a minute, then everything", async ({ page }) => {
  await page.clock.install();
  let status = 429;
  const { writes } = await signedIn(page, () => status);
  await toggleAircraft(page, LOCAL_AIRCRAFT);
  await expect.poll(() => writes).toEqual([FAVORITE_PUT]);
  status = 200;

  // Neither another change nor coming back online sends anything meanwhile.
  await toggleRoute(page);
  await page.evaluate(() => window.dispatchEvent(new Event("online")));
  await page.waitForTimeout(300);
  expect(writes).toHaveLength(1);
  expect(await queued(page)).toEqual([FAVORITE_PUT, FAVORITE_PUT]);

  await page.clock.fastForward(60_000);
  await expect.poll(() => writes).toHaveLength(3);
  await expect.poll(() => stored(page, QUEUE_KEY)).toBeNull();
});

test("a write answered 401 because the account is being deleted leaves nothing of it behind", async ({ page }) => {
  let answer = 503;
  const { writes } = await signedIn(page, () => answer);
  await toggleAircraft(page, LOCAL_AIRCRAFT);
  await expect.poll(() => writes).toHaveLength(1);
  await expect.poll(() => queued(page)).toEqual([FAVORITE_PUT]);
  let release = () => {};
  const held = new Promise<void>((resolve) => (release = resolve));
  let deletes = 0;
  await page.route("**/api/profile", async (route) => {
    if (route.request().method() !== "DELETE") return route.fallback();
    deletes++;
    await held;
    return route.fulfill({ status: 204 });
  });
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const done = page.evaluate(() => (window as any).__t.profile.deleteAccount());
  await expect.poll(() => deletes).toBe(1);
  // The account is gone, its answer still on the way: the unsent add is tried again and refused.
  answer = 401;
  const refused = page.waitForResponse("**/api/profile/favorite");
  await page.evaluate(() => window.dispatchEvent(new Event("online")));
  await refused;
  await page.waitForTimeout(200); // long enough for a wrong reaction to the 401
  release();
  expect(await done).toBe("done");
  for (const key of [LEFT_KEY, QUEUE_KEY, MERGED_KEY]) expect(await stored(page, key)).toBeNull();
  expect(await stored(page, AIRCRAFT_KEY)).toEqual([]);
});

test("a change made while the sign-out is on its way is set aside, not lost", async ({ page }) => {
  await signedIn(page, () => 503);
  let release = () => {};
  const held = new Promise<void>((resolve) => (release = resolve));
  let logouts = 0;
  await page.route("**/api/auth/logout", async (route) => {
    logouts++;
    await held;
    return route.fulfill({ status: 204 });
  });
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const done = page.evaluate(() => (window as any).__t.profile.signOutRemote());
  await expect.poll(() => logouts).toBe(1);
  await toggleAircraft(page, LOCAL_AIRCRAFT);
  release();
  expect(await done).toBe("done");
  expect(await stored(page, AIRCRAFT_KEY)).toEqual([]);
  expect(await stored(page, LEFT_KEY)).toMatchObject({ favorites: [{ itemKey: "4aad15" }] });
});

for (const [name, call] of [["signing out", "signOutRemote"], ["deleting the account", "deleteAccount"]]) {
  test(`${name} before the first merge went through leaves nothing the account has`, async ({ page }) => {
    await page.route("**/api/profile", (route) =>
      route.fulfill({ json: { provider: "google", favorites: [{ kind: "aircraft", itemKey: SERVER_AIRCRAFT.icao24, data: SERVER_AIRCRAFT }], watched: [] } }),
    );
    await page.route("**/api/profile/merge", (route) => route.fulfill({ status: 409 }));
    await page.route(/\/api\/(profile\/favorite|auth\/logout)/, (route) => route.fulfill({ status: 200 }));
    // This browser's own list also holds an aircraft the account has.
    await openModules(page, { [AIRCRAFT_KEY]: [LOCAL_AIRCRAFT, SERVER_AIRCRAFT] });
    expect(await initProfile(page)).toBe(true);
    await toggleRoute(page); // saved to the account
    await expect.poll(() => stored(page, QUEUE_KEY)).toBeNull();

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await page.evaluate((fn) => (window as any).__t.profile[fn](), call);
    expect(await stored(page, ROUTES_KEY)).toEqual([]);
    expect(await stored(page, AIRCRAFT_KEY)).toEqual([]);
    // What no account ever got is not lost.
    expect(await stored(page, LEFT_KEY)).toEqual({ favorites: [{ kind: "aircraft", itemKey: "4aad15", data: LOCAL_AIRCRAFT }], watched: [] });
  });
}

test("GET /api/profile 401 clears a queue left from an earlier session", async ({ page }) => {
  await page.route("**/api/profile", (route) => route.fulfill({ status: 401 }));
  await openModules(page, {
    [MERGED_KEY]: "1",
    [QUEUE_KEY]: [{ item: "favorite|aircraft|4aad15", method: "DELETE", url: "/api/profile/favorite?kind=aircraft&itemKey=4aad15", id: "a" }],
  });
  expect(await initProfile(page)).toBe(false);
  expect(await stored(page, QUEUE_KEY)).toBeNull();
});

for (const status of [400, 409, 413]) {
  test(`merge answered ${status}: stays signed in with the local lists, merges again next load`, async ({ page }) => {
    let mergeStatus = status;
    let merges = 0;
    await page.route("**/api/profile", (route) =>
      route.fulfill({ json: { provider: "google", favorites: [{ kind: "aircraft", itemKey: SERVER_AIRCRAFT.icao24, data: SERVER_AIRCRAFT }], watched: [] } }),
    );
    await page.route("**/api/profile/merge", (route) => {
      merges++;
      if (mergeStatus !== 200) return route.fulfill({ status: mergeStatus });
      return route.fulfill({
        json: {
          favorites: [
            { kind: "aircraft", itemKey: SERVER_AIRCRAFT.icao24, data: SERVER_AIRCRAFT },
            { kind: "aircraft", itemKey: LOCAL_AIRCRAFT.icao24, data: LOCAL_AIRCRAFT },
          ],
          watched: [],
        },
      });
    });
    await openModules(page, { [AIRCRAFT_KEY]: [LOCAL_AIRCRAFT] });

    expect(await initProfile(page)).toBe(true);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    expect(await page.evaluate(() => (window as any).__t.profile.isSignedIn())).toBe(true);
    expect(await stored(page, AIRCRAFT_KEY)).toEqual([LOCAL_AIRCRAFT]);
    expect(await stored(page, MERGED_KEY)).toBeNull();

    mergeStatus = 200;
    expect(await initProfile(page)).toBe(true);
    expect(merges).toBe(2);
    expect(await stored(page, AIRCRAFT_KEY)).toEqual([SERVER_AIRCRAFT, LOCAL_AIRCRAFT]);
    expect(await stored(page, MERGED_KEY)).toBe(1);
  });
}

test("a reload with writes still queued keeps them over the server's lists until replayed", async ({ page }) => {
  let status = 503;
  const writes: string[] = [];
  await page.route("**/api/profile", (route) =>
    route.fulfill({ json: { provider: "google", favorites: [{ kind: "aircraft", itemKey: SERVER_AIRCRAFT.icao24, data: SERVER_AIRCRAFT }], watched: [] } }),
  );
  await page.route(/\/api\/profile\/(favorite|watched)/, (route) => {
    const r = route.request();
    writes.push(`${r.method()} ${new URL(r.url()).pathname}`);
    return route.fulfill({ status });
  });
  await openModules(page, { [MERGED_KEY]: "1" });
  expect(await initProfile(page)).toBe(true);
  expect(await stored(page, AIRCRAFT_KEY)).toEqual([SERVER_AIRCRAFT]);

  // Delete the server's aircraft, add a local one and a watched flight: all answered 503, so all queued.
  await toggleAircraft(page, SERVER_AIRCRAFT);
  await toggleAircraft(page, LOCAL_AIRCRAFT);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  await page.evaluate((w) => (window as any).__t.watchlist.saveWatched([w]), LOCAL_WATCHED);
  await expect.poll(async () => ((await stored(page, QUEUE_KEY)) as unknown[] | null)?.length).toBe(3);

  // Reload: the server still has the old lists and still answers 503.
  await openModules(page);
  expect(await initProfile(page)).toBe(true);
  expect(await stored(page, AIRCRAFT_KEY)).toEqual([LOCAL_AIRCRAFT]);
  expect(await stored(page, WATCHED_KEY)).toEqual([LOCAL_WATCHED]);

  // The server recovers: the next load replays the queue in order and empties it.
  status = 200;
  const before = writes.length;
  await openModules(page);
  expect(await initProfile(page)).toBe(true);
  await expect.poll(() => stored(page, QUEUE_KEY)).toBeNull();
  expect(writes.slice(before)).toEqual(["DELETE /api/profile/favorite", "PUT /api/profile/favorite", "PUT /api/profile/watched"]);
});

test("a write made in another tab while one is in flight is not dropped", async ({ page }) => {
  let release: () => void = () => {};
  const held = new Promise<void>((resolve) => (release = resolve));
  const { writes } = await signedIn(page, () => 200);
  await page.unroute(/\/api\/profile\/(favorite|watched)/);
  await page.route(/\/api\/profile\/(favorite|watched)/, async (route) => {
    writes.push(`${route.request().method()} ${new URL(route.request().url()).pathname}`);
    if (writes.length === 1) await held; // hold the first write in flight
    return route.fulfill({ status: 200 });
  });

  await toggleAircraft(page, LOCAL_AIRCRAFT);
  await expect.poll(() => writes).toEqual([FAVORITE_PUT]);
  // Another tab coalesces a newer op on the same item into the shared queue.
  await page.evaluate(() => {
    const q = JSON.parse(localStorage.getItem("flighttracker:profileQueue")!);
    q[0] = { ...q[0], method: "DELETE", url: "/api/profile/favorite?kind=aircraft&itemKey=4aad15", body: undefined, id: "other-tab" };
    localStorage.setItem("flighttracker:profileQueue", JSON.stringify(q));
  });
  release();
  // The in-flight PUT's answer removes only itself; the other tab's DELETE stays and is sent.
  await toggleRoute(page);
  await expect.poll(() => writes).toEqual([FAVORITE_PUT, "DELETE /api/profile/favorite", FAVORITE_PUT]);
  await expect.poll(() => stored(page, QUEUE_KEY)).toBeNull();
});
