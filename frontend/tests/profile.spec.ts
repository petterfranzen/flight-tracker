import { expect, test, type Page, type Request } from "@playwright/test";
import { mockFlightApi, waitForMapReady } from "./helpers";

// The sign-in sync core (src/profile.ts, section9-hq #261 steps 6a and 6b).
// These drive the module directly on a blank page of the dev server, with
// /api/profile mocked. The UI (step 7) is profile-menu.spec.ts.

const ROUTES_KEY = "flighttracker:favoriteRoutes";
const AIRCRAFT_KEY = "flighttracker:favoriteAircraft";
const WATCHED_KEY = "flighttracker:watchedFlights";
const SESSION_KEY = "flighttracker:profileSession";
const OFFERED_KEY = "flighttracker:signInOffered";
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

/** A blank same-origin page with src/profile.ts, favorites.ts and watchlist.ts on window.__t; the server offers sign-in unless `storage` says otherwise. */
async function openModules(page: Page, storage: Record<string, unknown> = {}): Promise<void> {
  await page.route("**/profile-test", (route) => route.fulfill({ contentType: "text/html", body: "<!doctype html><title>t</title>" }));
  await page.goto("/profile-test");
  await page.evaluate((entries) => {
    for (const [k, v] of Object.entries(entries)) localStorage.setItem(k, typeof v === "string" ? v : JSON.stringify(v));
  }, { [OFFERED_KEY]: "google", ...storage });
  await page.addScriptTag({
    type: "module",
    content: `
      import * as profile from "/src/profile.ts";
      import * as favorites from "/src/favorites.ts";
      import * as watchlist from "/src/watchlist.ts";
      window.__t = { profile, favorites, watchlist };
      profile.followOtherTabs();`,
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
  test(`GET /api/profile ${status} with a known session: ${status === 401 ? "signed out, the account's lists gone" : "still signed in, lists kept"}`, async ({ page }) => {
    const seen = profileRequests(page);
    await page.route("**/api/profile**", (route) => route.fulfill({ status }));
    await openModules(page, { [AIRCRAFT_KEY]: [LOCAL_AIRCRAFT], [SESSION_KEY]: "google" });

    expect(await initProfile(page)).toBe(status !== 401);
    expect(seen.map((r) => `${r.method()} ${new URL(r.url()).pathname}`)).toEqual(["GET /api/profile"]);
    expect(await stored(page, AIRCRAFT_KEY)).toEqual(status === 401 ? [] : [LOCAL_AIRCRAFT]);
    // Only a missing answer is worth telling about: a 404 is one.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    expect(await page.evaluate(() => (window as any).__t.profile.isUnavailable())).toBe(status === 503);
    expect(await page.evaluate((key) => localStorage.getItem(key), SESSION_KEY)).toBe(status === 401 ? null : "google");
  });

  test(`GET /api/profile ${status} with no session: this browser's own lists stay, and nothing is written`, async ({ page }) => {
    const seen = profileRequests(page);
    await page.route("**/api/profile**", (route) => route.fulfill({ status }));
    await openModules(page, { [AIRCRAFT_KEY]: [LOCAL_AIRCRAFT] });
    expect(await initProfile(page)).toBe(false);
    expect(await stored(page, AIRCRAFT_KEY)).toEqual([LOCAL_AIRCRAFT]);
    await toggleRoute(page);
    await page.waitForTimeout(200);
    expect(seen).toHaveLength(1);
    expect(await stored(page, ROUTES_KEY)).toEqual([ROUTE]);
  });
}

test("sign-in not offered: nothing is asked, and the lists are this browser's own", async ({ page }) => {
  const seen = profileRequests(page);
  await openModules(page, { [OFFERED_KEY]: "", [AIRCRAFT_KEY]: [LOCAL_AIRCRAFT] });
  expect(await initProfile(page)).toBe(false);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  expect(await page.evaluate(() => (window as any).__t.profile.profileState())).toBe("local");
  await toggleRoute(page);
  await page.waitForTimeout(200);
  expect(seen).toEqual([]);
  expect(await stored(page, ROUTES_KEY)).toEqual([ROUTE]);
  expect(await stored(page, AIRCRAFT_KEY)).toEqual([LOCAL_AIRCRAFT]);
});

test("first sign-in: this browser's own lists are set aside, and join the account when the person says so", async ({ page, baseURL }) => {
  const seen = profileRequests(page);
  let mergeBody: unknown = null;
  const server = { kind: "aircraft", itemKey: SERVER_AIRCRAFT.icao24, data: SERVER_AIRCRAFT };
  await page.route("**/api/profile", (route) => route.fulfill({ json: { provider: "google", favorites: [server], watched: [] } }));
  await page.route("**/api/profile/merge", (route) => {
    mergeBody = route.request().postDataJSON();
    return route.fulfill({
      json: {
        provider: "google",
        favorites: [server, { kind: "aircraft", itemKey: LOCAL_AIRCRAFT.icao24, data: LOCAL_AIRCRAFT }],
        watched: [{ flightNumber: "SK528", flightDate: "2026-12-01", airport: "ARN", label: "LHR → ARN" }],
      },
    });
  });
  await page.context().addCookies([{ name: "XSRF-TOKEN", value: "tok-1", url: baseURL! }]);
  await openModules(page, { [AIRCRAFT_KEY]: [LOCAL_AIRCRAFT], [WATCHED_KEY]: [LOCAL_WATCHED] });

  expect(await initProfile(page)).toBe(true);
  // Nothing is added unasked, however often the page loads.
  expect(await initProfile(page)).toBe(true);
  expect(mergeBody).toBeNull();
  expect(await stored(page, AIRCRAFT_KEY)).toEqual([SERVER_AIRCRAFT]);
  expect(await stored(page, WATCHED_KEY)).toEqual([]);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  expect(await page.evaluate(() => (window as any).__t.profile.leftoverCounts())).toEqual({ aircraft: 1, routes: 0, watched: 1 });

  expect(await takeLeftovers(page, true)).toBe("done");
  expect(mergeBody).toEqual({
    favorites: [{ kind: "aircraft", itemKey: "4aad15", data: LOCAL_AIRCRAFT }],
    watched: [{ flightNumber: "SK528", flightDate: "2026-12-01", airport: "ARN", label: "LHR → ARN" }],
  });
  const merges = seen.filter((r) => r.method() === "POST");
  expect(merges).toHaveLength(1);
  expect(merges[0].headers()["x-xsrf-token"]).toBe("tok-1");
  expect(await stored(page, AIRCRAFT_KEY)).toEqual([SERVER_AIRCRAFT, LOCAL_AIRCRAFT]);
  expect(await stored(page, WATCHED_KEY)).toEqual([LOCAL_WATCHED]);
  expect(await stored(page, LEFT_KEY)).toBeNull();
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
  await openModules(page, { [SESSION_KEY]: "google" });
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

/** The signed-in person's answer about what is set aside. */
function takeLeftovers(page: Page, add: boolean): Promise<string> {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return page.evaluate((yes) => (window as any).__t.profile.takeLeftovers(yes), add);
}

const LOCAL_LEFT = { favorites: [{ kind: "aircraft", itemKey: "4aad15", data: LOCAL_AIRCRAFT }], watched: [] };

test("a write answered 401 switches to signed out", async ({ page }) => {
  let writes = 0;
  await page.route("**/api/profile", (route) => route.fulfill({ json: { provider: "google", favorites: [], watched: [] } }));
  await page.route("**/api/profile/favorite**", (route) => {
    writes++;
    return route.fulfill({ status: 401 });
  });
  await openModules(page, { [SESSION_KEY]: "google" });
  expect(await initProfile(page)).toBe(true);

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  await page.evaluate((a) => (window as any).__t.favorites.toggleFavoriteAircraft([], a), LOCAL_AIRCRAFT);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  await expect.poll(() => page.evaluate(() => (window as any).__t.profile.isSignedIn())).toBe(false);
  expect(await stored(page, SESSION_KEY)).toBeNull();
  // Signed out now: the next change stays local.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  await page.evaluate(() => (window as any).__t.favorites.toggleFavoriteAircraft([], { icao24: "abc123", registration: null, callsign: null }));
  await page.waitForTimeout(200);
  expect(writes).toBe(1);
  expect(await stored(page, AIRCRAFT_KEY)).toEqual([{ icao24: "abc123", registration: null, callsign: null }]);
});

// Step 6b: the offline queue, and a refused merge.

/**
 * Signed in with every write recorded and answered by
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
  await openModules(page, { [SESSION_KEY]: "google", ...storage });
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
  expect(await stored(page, SESSION_KEY)).toBeNull();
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
  for (const key of [LEFT_KEY, QUEUE_KEY]) expect(await stored(page, key)).toBeNull();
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
  test(`${name} with the leftovers refused leaves nothing the account has`, async ({ page }) => {
    await page.route("**/api/profile", (route) =>
      route.fulfill({ json: { provider: "google", favorites: [{ kind: "aircraft", itemKey: SERVER_AIRCRAFT.icao24, data: SERVER_AIRCRAFT }], watched: [] } }),
    );
    await page.route("**/api/profile/merge", (route) => route.fulfill({ status: 409 }));
    await page.route(/\/api\/(profile\/favorite|auth\/logout)/, (route) => route.fulfill({ status: 200 }));
    await openModules(page, { [AIRCRAFT_KEY]: [LOCAL_AIRCRAFT] });
    expect(await initProfile(page)).toBe(true);
    expect(await takeLeftovers(page, true)).toBe("failed");
    await toggleRoute(page); // saved to the account
    await expect.poll(() => stored(page, QUEUE_KEY)).toBeNull();

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await page.evaluate((fn) => (window as any).__t.profile[fn](), call);
    expect(await stored(page, ROUTES_KEY)).toEqual([]);
    expect(await stored(page, AIRCRAFT_KEY)).toEqual([]);
    // What no account ever got is not lost.
    expect(await stored(page, LEFT_KEY)).toEqual(LOCAL_LEFT);
  });
}

test("GET /api/profile 401 clears a queue left from an earlier session", async ({ page }) => {
  await page.route("**/api/profile", (route) => route.fulfill({ status: 401 }));
  await openModules(page, {
    [SESSION_KEY]: "google",
    [QUEUE_KEY]: [{ item: "favorite|aircraft|4aad15", method: "DELETE", url: "/api/profile/favorite?kind=aircraft&itemKey=4aad15", id: "a" }],
  });
  expect(await initProfile(page)).toBe(false);
  expect(await stored(page, QUEUE_KEY)).toBeNull();
});

for (const status of [400, 404, 409, 413, 429, 503]) {
  test(`leftovers answered ${status}: still signed in, set aside, and added when asked again`, async ({ page }) => {
    let mergeStatus = status;
    const server = { kind: "aircraft", itemKey: SERVER_AIRCRAFT.icao24, data: SERVER_AIRCRAFT };
    await page.route("**/api/profile", (route) => route.fulfill({ json: { provider: "google", favorites: [server], watched: [] } }));
    await page.route("**/api/profile/merge", (route) => {
      if (mergeStatus !== 200) return route.fulfill({ status: mergeStatus });
      return route.fulfill({ json: { favorites: [server, ...LOCAL_LEFT.favorites], watched: [] } });
    });
    await openModules(page, { [AIRCRAFT_KEY]: [LOCAL_AIRCRAFT] });
    expect(await initProfile(page)).toBe(true);

    expect(await takeLeftovers(page, true)).toBe("failed");
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    expect(await page.evaluate(() => (window as any).__t.profile.isSignedIn())).toBe(true);
    expect(await stored(page, AIRCRAFT_KEY)).toEqual([SERVER_AIRCRAFT]);
    expect(await stored(page, LEFT_KEY)).toEqual(LOCAL_LEFT);

    mergeStatus = 200;
    expect(await takeLeftovers(page, true)).toBe("done");
    expect(await stored(page, AIRCRAFT_KEY)).toEqual([SERVER_AIRCRAFT, LOCAL_AIRCRAFT]);
    expect(await stored(page, LEFT_KEY)).toBeNull();
  });
}

const plane = (n: number, prefix = "a") => ({ icao24: `${prefix}${n.toString(16).padStart(5, "0")}`, registration: `R${n}`, callsign: `CS${n}` });
const planes = (count: number, prefix = "a") => Array.from({ length: count }, (_, i) => plane(i, prefix));
const asFavorite = (a: { icao24: string }) => ({ kind: "aircraft", itemKey: a.icao24, data: a });

/** /api/profile and its merge, with the server's caps: over them it refuses the whole merge. */
async function serveProfile(page: Page, account: { favorites: { itemKey: string }[]; watched: unknown[] }): Promise<void> {
  const answer = () => ({ json: { provider: "google", ...account } });
  await page.route("**/api/profile", (route) => route.fulfill(answer()));
  await page.route("**/api/profile/merge", (route) => {
    const body = route.request().postDataJSON();
    const has = new Set(account.favorites.map((f) => f.itemKey));
    const favorites = [...account.favorites, ...body.favorites.filter((f: { itemKey: string }) => !has.has(f.itemKey))];
    const watched = [...account.watched, ...body.watched];
    if (body.favorites.length > 200 || body.watched.length > 50) return route.fulfill({ status: 400 });
    if (favorites.length > 200 || watched.length > 50) return route.fulfill({ status: 409 });
    Object.assign(account, { favorites, watched });
    return route.fulfill(answer());
  });
}

test("more leftovers than an account holds: the newest go in, and the rest stays set aside until it is removed", async ({ page }) => {
  const flights = Array.from({ length: 53 }, (_, i) => ({ ...LOCAL_WATCHED, flightNumber: `SK${i}` }));
  const account = { favorites: [], watched: [] };
  await serveProfile(page, account);
  await openModules(page, { [AIRCRAFT_KEY]: planes(230), [ROUTES_KEY]: [ROUTE], [WATCHED_KEY]: flights });
  expect(await initProfile(page)).toBe(true);

  expect(await takeLeftovers(page, true)).toBe("part");
  // The route and the last 199 aircraft; the last 50 flights.
  expect(await stored(page, ROUTES_KEY)).toEqual([ROUTE]);
  expect(await stored(page, AIRCRAFT_KEY)).toEqual(planes(230).slice(31));
  expect(((await stored(page, WATCHED_KEY)) as { flightNumber: string }[]).map((w) => w.flightNumber)).toEqual(flights.slice(3).map((w) => w.flightNumber));
  const rest = (await stored(page, LEFT_KEY)) as { favorites: unknown[]; watched: { flightNumber: string }[] };
  expect(rest.favorites).toEqual(planes(31).map(asFavorite));
  expect(rest.watched.map((w) => w.flightNumber)).toEqual(["SK0", "SK1", "SK2"]);

  // Still no room: nothing changes.
  expect(await takeLeftovers(page, true)).toBe("full");
  expect(await stored(page, LEFT_KEY)).toEqual(rest);
  expect(account.favorites).toHaveLength(200);

  expect(await takeLeftovers(page, false)).toBe("done");
  expect(await stored(page, LEFT_KEY)).toBeNull();
  expect(account.favorites).toHaveLength(200);
});

test("leftovers the account has already take no room, and leave the browser", async ({ page }) => {
  const account = { favorites: planes(199, "b").map(asFavorite), watched: [] };
  await serveProfile(page, account);
  await openModules(page, { [AIRCRAFT_KEY]: [plane(1, "b"), plane(1), plane(2, "b"), plane(2)] });
  expect(await initProfile(page)).toBe(true);
  expect(await takeLeftovers(page, true)).toBe("part");
  expect(account.favorites.at(-1)).toEqual(asFavorite(plane(2)));
  expect(await stored(page, LEFT_KEY)).toEqual({ favorites: [asFavorite(plane(1))], watched: [] });
});

/** From now on the browser refuses to store `keys`, as when its storage is full; none: it takes everything again. */
async function refuseStorage(page: Page, keys: string[]): Promise<void> {
  await page.evaluate((refused) => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const w = window as any;
    w.__setItem ??= Storage.prototype.setItem;
    Storage.prototype.setItem = function (key: string, value: string) {
      if (refused.includes(key)) throw new DOMException("full", "QuotaExceededError");
      w.__setItem.call(this, key, value);
    };
  }, keys);
}

function isStorageFull(page: Page): Promise<boolean> {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return page.evaluate(() => (window as any).__t.profile.isStorageFull());
}

test("first sign-in while the browser cannot store the copy: the lists stay, and the account opens once it can", async ({ page }) => {
  await serveProfile(page, { favorites: [asFavorite(SERVER_AIRCRAFT)], watched: [] });
  await openModules(page, { [AIRCRAFT_KEY]: [LOCAL_AIRCRAFT], [WATCHED_KEY]: [LOCAL_WATCHED] });
  await refuseStorage(page, [LEFT_KEY]);
  expect(await initProfile(page)).toBe(false);
  expect(await isStorageFull(page)).toBe(true);
  expect(await stored(page, AIRCRAFT_KEY)).toEqual([LOCAL_AIRCRAFT]);
  expect(await stored(page, WATCHED_KEY)).toEqual([LOCAL_WATCHED]);
  expect(await page.evaluate((key) => localStorage.getItem(key), SESSION_KEY)).toBeNull();

  await refuseStorage(page, []);
  expect(await initProfile(page)).toBe(true);
  expect(await isStorageFull(page)).toBe(false);
  expect(await stored(page, AIRCRAFT_KEY)).toEqual([SERVER_AIRCRAFT]);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  expect(await page.evaluate(() => (window as any).__t.profile.leftoverCounts())).toEqual({ aircraft: 1, routes: 0, watched: 1 });
});

test("first sign-in while the browser cannot store the account's lists: none passes for the account's, and nothing is lost", async ({ page }) => {
  await serveProfile(page, { favorites: [asFavorite(SERVER_AIRCRAFT)], watched: [] });
  await openModules(page, { [AIRCRAFT_KEY]: [LOCAL_AIRCRAFT] });
  await refuseStorage(page, [WATCHED_KEY]);
  expect(await initProfile(page)).toBe(false);
  expect(await isStorageFull(page)).toBe(true);
  expect(await stored(page, AIRCRAFT_KEY)).toEqual([]);
  expect(await stored(page, LEFT_KEY)).toEqual(LOCAL_LEFT);

  await refuseStorage(page, []);
  expect(await initProfile(page)).toBe(true);
  expect(await stored(page, AIRCRAFT_KEY)).toEqual([SERVER_AIRCRAFT]);
  expect(await stored(page, LEFT_KEY)).toEqual(LOCAL_LEFT);
});

test("a session that ends while the browser cannot set unsent changes aside keeps them waiting", async ({ page }) => {
  let status = 503;
  await page.route("**/api/profile**", (route) => route.fulfill({ status }));
  await openModules(page, { [SESSION_KEY]: "google" });
  expect(await initProfile(page)).toBe(true);
  await toggleAircraft(page, LOCAL_AIRCRAFT);
  await expect.poll(async () => ((await stored(page, QUEUE_KEY)) as unknown[] | null)?.length).toBe(1);

  await refuseStorage(page, [LEFT_KEY]);
  status = 401;
  expect(await initProfile(page)).toBe(false);
  expect(await stored(page, AIRCRAFT_KEY)).toEqual([]);
  expect(await stored(page, QUEUE_KEY)).toHaveLength(1);

  await refuseStorage(page, []);
  await initProfile(page);
  expect(await stored(page, QUEUE_KEY)).toBeNull();
  expect(await stored(page, LEFT_KEY)).toEqual(LOCAL_LEFT);
});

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
  await openModules(page, { [SESSION_KEY]: "google" });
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
