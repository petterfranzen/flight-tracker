import { expect, test } from "@playwright/test";
import { LIVE_FIXTURE, mockFlightApi, mockSignIn, searchFlight, waitForMapReady } from "./helpers";
import { cookieNameFor, loadList, parseList, retireListCookie, saveList } from "../src/persist";
import type { FavoriteAircraft } from "../src/favorites";

// Favorites and watched flights live in localStorage only (see src/persist.ts).
// Earlier versions also copied each list into a cookie, sent on every request;
// the page removes those, and keeps the lists. The pure/stubbed checks below run without a page and
// cover the store-selection logic directly; the browser tests drive it the
// way a user does.

const KEY = "flighttracker:favoriteAircraft";
const COOKIE = cookieNameFor(KEY);
const ROUTES_KEY = "flighttracker:favoriteRoutes";
const WATCHED_KEY = "flighttracker:watchedFlights";

const oneFav: FavoriteAircraft[] = [{ icao24: "4aad15", registration: "SE-ABC", callsign: "SAS123" }];

/** Reads a cookie's decoded value in the page (or null). */
function cookieValue(page: import("@playwright/test").Page, name: string): Promise<string | null> {
  return page.evaluate((n) => {
    const prefix = `${n}=`;
    for (const part of document.cookie.split("; ")) {
      if (part.startsWith(prefix)) return decodeURIComponent(part.slice(prefix.length));
    }
    return null;
  }, name);
}

// --- the store logic, against a stubbed localStorage/document ---

/** A minimal cookie jar + localStorage, installed as Node globals for the tests that follow. */
function installFakeDom() {
  const cookies = new Map<string, string>();
  const storage = new Map<string, string>();
  const cookieWrites: string[] = [];
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const g = globalThis as any;
  g.document = {
    get cookie() {
      return [...cookies].map(([k, v]) => `${k}=${v}`).join("; ");
    },
    set cookie(raw: string) {
      cookieWrites.push(raw);
      const [pair, ...attrs] = raw.split("; ");
      const name = pair.slice(0, pair.indexOf("="));
      const value = pair.slice(pair.indexOf("=") + 1);
      const maxAge = attrs.find((a) => a.toLowerCase().startsWith("max-age="));
      if (maxAge && Number(maxAge.split("=")[1]) <= 0) cookies.delete(name);
      else cookies.set(name, value);
    },
  };
  g.localStorage = {
    getItem: (k: string) => (storage.has(k) ? storage.get(k)! : null),
    setItem: (k: string, v: string) => void storage.set(k, String(v)),
    removeItem: (k: string) => void storage.delete(k),
    clear: () => storage.clear(),
  };
  const restore = () => {
    delete g.document;
    delete g.localStorage;
  };
  return { cookies, storage, cookieWrites, restore };
}

test.describe("persist (stubbed storage)", () => {
  let dom: ReturnType<typeof installFakeDom>;
  test.beforeEach(() => {
    dom = installFakeDom();
  });
  test.afterEach(() => dom.restore());

  test("save writes localStorage and no cookie", () => {
    saveList(KEY, oneFav);
    expect(JSON.parse(dom.storage.get(KEY)!)).toEqual(oneFav);
    expect(dom.cookieWrites).toEqual([]);
  });

  test("a list the old cookie also holds: the cookie goes, the list stays", () => {
    dom.storage.set(KEY, JSON.stringify(oneFav));
    dom.cookies.set(COOKIE, encodeURIComponent(JSON.stringify(oneFav)));
    retireListCookie(KEY);
    expect(dom.cookies.has(COOKIE)).toBe(false);
    expect(loadList<FavoriteAircraft>(KEY)).toEqual(oneFav);
  });

  test("a list only the old cookie holds moves to localStorage first", () => {
    dom.cookies.set(COOKIE, encodeURIComponent(JSON.stringify(oneFav)));
    retireListCookie(KEY);
    expect(dom.cookies.has(COOKIE)).toBe(false);
    expect(JSON.parse(dom.storage.get(KEY)!)).toEqual(oneFav);
  });

  test("when localStorage refuses the write, the cookie stays and is read", () => {
    localStorage.setItem = () => {
      throw new Error("quota");
    };
    dom.cookies.set(COOKIE, encodeURIComponent(JSON.stringify(oneFav)));
    retireListCookie(KEY);
    expect(dom.cookies.has(COOKIE)).toBe(true);
    expect(loadList<FavoriteAircraft>(KEY)).toEqual(oneFav);
  });

  test("a corrupt cookie is dropped", () => {
    dom.cookies.set(COOKIE, encodeURIComponent("{not json"));
    retireListCookie(KEY);
    expect(dom.cookies.has(COOKIE)).toBe(false);
    expect(loadList<FavoriteAircraft>(KEY)).toEqual([]);
  });

  test("an empty stored list is trusted and not resurrected from a stale cookie", () => {
    dom.storage.set(KEY, "[]");
    dom.cookies.set(COOKIE, encodeURIComponent(JSON.stringify(oneFav)));
    retireListCookie(KEY);
    expect(loadList<FavoriteAircraft>(KEY)).toEqual([]);
  });
});

test.describe("persist helpers (pure)", () => {
  test("parseList ignores corrupt, empty and non-array JSON", () => {
    expect(parseList("{not json")).toBeNull();
    expect(parseList('{"a":1}')).toBeNull();
    expect(parseList(null)).toBeNull();
    expect(parseList("")).toBeNull();
    expect(parseList("[]")).toEqual([]);
  });

  test("cookieNameFor flattens keys into a valid cookie name", () => {
    expect(cookieNameFor("flighttracker:favoriteRoutes")).toBe("ft_flighttracker_favoriteRoutes");
  });
});

// --- the same behaviour through the browser ---

/** Search for the callsign, select the result, and favorite the aircraft in its details panel. */
async function addFavoriteThroughUi(page: import("@playwright/test").Page): Promise<FavoriteAircraft> {
  const target = LIVE_FIXTURE.find((p) => p.icao24 === "4aad15")!;
  await (await searchFlight(page, target.callsign!)).getByRole("button", { name: "Go to" }).click();
  await page.getByText(`ICAO24 ${target.icao24.toUpperCase()}`).waitFor({ timeout: 5_000 });
  await page.getByRole("button", { name: "Favorite this aircraft", exact: true }).click();
  return { icao24: target.icao24, callsign: target.callsign! };
}

test.describe("favorites storage (browser)", () => {
  // Each test boots the map (and most reload it); give the slow ones room.
  test.describe.configure({ timeout: 60_000 });

  test("favoriting an aircraft keeps it in localStorage, not in a cookie", async ({ page }) => {
    await mockFlightApi(page);
    await mockSignIn(page);
    await page.goto("/");
    await waitForMapReady(page);

    const fav = await addFavoriteThroughUi(page);

    await expect(page.locator(".favorites-panel-toggle")).toHaveText("★ Favorites (1) ▼");
    expect(parseList<FavoriteAircraft>(await page.evaluate((k) => localStorage.getItem(k), KEY))).toEqual([
      { icao24: fav.icao24, registration: null, callsign: fav.callsign },
    ]);
    expect(await cookieValue(page, COOKIE)).toBeNull();
  });

  test("long lists leave no list cookies behind, and nothing is lost", async ({ page }) => {
    // What a browser holds after an earlier version: whole lists in localStorage, the newest entries in
    // cookies. The aircraft are gone from localStorage, so the cookie is their only copy.
    const aircraft = Array.from({ length: 45 }, (_, i) => ({ icao24: i.toString(16).padStart(6, "0"), callsign: `FLT${i}` }));
    const routes = Array.from({ length: 60 }, (_, i) => ({ origin: `EA${i}`, originName: null, originIata: null, destination: "ESSA", destinationName: null, destinationIata: null }));
    const watched = [{ flightNumber: "BA778", date: "2026-11-05", airport: "ARN", label: "LHR → ARN" }];
    await mockFlightApi(page);
    // Signed in, with the server not answering: the lists shown are the ones stored here.
    (await mockSignIn(page)).down = true;
    await page.addInitScript(
      ([routesKey, watchedKey, r, w, cookies]) => {
        if (sessionStorage.getItem("seeded")) return;
        sessionStorage.setItem("seeded", "1");
        localStorage.setItem(routesKey, JSON.stringify(r));
        localStorage.setItem(watchedKey, JSON.stringify(w));
        for (const [name, list] of cookies) document.cookie = `${name}=${encodeURIComponent(JSON.stringify(list))}; Path=/; Max-Age=3600`;
      },
      [
        ROUTES_KEY,
        WATCHED_KEY,
        routes,
        watched,
        [
          [COOKIE, aircraft],
          [cookieNameFor(ROUTES_KEY), routes.slice(-20)],
          [cookieNameFor(WATCHED_KEY), watched],
        ],
      ] as const,
    );
    await page.goto("/");
    await waitForMapReady(page);

    const cookies = (await page.context().cookies()).map((c) => c.name);
    for (const key of [KEY, ROUTES_KEY, WATCHED_KEY]) expect(cookies).not.toContain(cookieNameFor(key));
    const stored = (key: string) => page.evaluate((k) => JSON.parse(localStorage.getItem(k) ?? "null"), key);
    expect(await stored(KEY)).toEqual(aircraft);
    expect(await stored(ROUTES_KEY)).toEqual(routes);
    expect(await stored(WATCHED_KEY)).toEqual(watched);
    await expect(page.locator(".favorites-panel-toggle")).toHaveText("★ Favorites (105) ▼");

    await page.reload();
    await waitForMapReady(page);
    await expect(page.locator(".favorites-panel-toggle")).toHaveText("★ Favorites (105) ▼");
  });
});
