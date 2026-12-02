/**
 * Optional sign-in, the sync core (section9-hq #261 step 6a, design #84 §3).
 * No UI here (step 7) and no offline queue (step 6b).
 *
 * - Signed out (no session, the profile flag off, the endpoints absent): the
 *   app works exactly as before, from localStorage and its cookie copy
 *   (persist.ts). Nothing here sends a request until initProfile() runs, and
 *   main.ts does not call it yet: the server has no signal that login is on
 *   other than GET /api/profile itself (503 with the flag off), so the
 *   production request pattern stays unchanged until step 7 wires it in.
 * - Signed in: GET /api/profile answers 200. On the first sign-in in this
 *   browser the local lists are union-merged with the profile through
 *   POST /api/profile/merge, and the merged lists replace the local ones.
 *   After that the server is the source of truth: each load adopts its lists.
 * - Write-through: while signed in, every favourite or watched add/remove is
 *   also sent as PUT/DELETE /api/profile/favorite|watched with the
 *   X-XSRF-TOKEN header. localStorage stays the cache the UI renders from.
 *   A 401 (session gone) switches back to signed out; other failures are
 *   dropped for now (step 6b queues and replays them).
 */
import { AIRCRAFT_KEY, ROUTES_KEY, routeKey, type FavoriteAircraft, type FavoriteRoute } from "./favorites";
import { loadList, saveList, setSaveListener } from "./persist";
import { WATCHED_KEY, watchKey, type WatchedFlight } from "./watchlist";

/** One favourite as the profile API speaks it (D4). */
export interface ProfileFavorite {
  kind: "route" | "aircraft";
  itemKey: string;
  data: FavoriteRoute | FavoriteAircraft;
}

/** One watched flight as the profile API speaks it (D4): the local `date` is `flightDate` there. */
export interface ProfileWatched {
  flightNumber: string;
  flightDate: string;
  airport: string;
  label: string | null;
}

/** GET /api/profile, and the merge's answer (D4). */
export interface ProfileSnapshot {
  provider?: string;
  favorites: ProfileFavorite[];
  watched: ProfileWatched[];
}

/** Set once this browser's lists have been merged into the signed-in profile; cleared on sign-out. */
const MERGED_KEY = "flighttracker:profileMerged";

let signedIn = false;

export function isSignedIn(): boolean {
  return signedIn;
}

/**
 * Detects the session and syncs the lists. Resolves true when signed in.
 * Any answer but a 2xx with lists (401, 404, the flag-off 503, a network
 * error) leaves the app signed out with the local lists untouched.
 */
export async function initProfile(): Promise<boolean> {
  setSignedOut();
  const profile = await requestSnapshot("GET", "/api/profile");
  if (!profile) return false;
  let lists = profile;
  if (!hasMerged()) {
    // The merge endpoint (step 5b-3) may not exist yet: a 404 is "not signed in".
    const merged = await requestSnapshot("POST", "/api/profile/merge", localSnapshot());
    if (!merged) return false;
    lists = merged;
    writeMarker(true);
  }
  adopt(lists);
  signedIn = true;
  setSaveListener(writeThrough);
  return true;
}

function setSignedOut(): void {
  signedIn = false;
  setSaveListener(null);
}

/** The session is gone: back to the local lists only, and merge again on the next sign-in. */
function signOut(): void {
  setSignedOut();
  writeMarker(false);
}

function hasMerged(): boolean {
  try {
    return localStorage.getItem(MERGED_KEY) !== null;
  } catch {
    return false;
  }
}

function writeMarker(merged: boolean): void {
  try {
    if (merged) localStorage.setItem(MERGED_KEY, "1");
    else localStorage.removeItem(MERGED_KEY);
  } catch {
    // best-effort, like persist.ts
  }
}

function localSnapshot(): ProfileSnapshot {
  const routes = loadList<FavoriteRoute>(ROUTES_KEY).map(routeFavorite);
  const aircraft = loadList<FavoriteAircraft>(AIRCRAFT_KEY).map(aircraftFavorite);
  return { favorites: [...routes, ...aircraft], watched: loadList<WatchedFlight>(WATCHED_KEY).map(toProfileWatched) };
}

/** Replaces the local lists with the profile's. Runs before the write-through listener is set, so it sends nothing. */
function adopt(snapshot: ProfileSnapshot): void {
  const favorites = snapshot.favorites ?? [];
  saveList(ROUTES_KEY, favorites.filter((f) => f.kind === "route").map((f) => f.data as FavoriteRoute));
  saveList(AIRCRAFT_KEY, favorites.filter((f) => f.kind === "aircraft").map((f) => f.data as FavoriteAircraft));
  saveList(
    WATCHED_KEY,
    (snapshot.watched ?? []).map((w): WatchedFlight => ({
      flightNumber: w.flightNumber,
      date: w.flightDate,
      airport: w.airport,
      label: w.label ?? "",
    })),
  );
}

function routeFavorite(r: FavoriteRoute): ProfileFavorite {
  return { kind: "route", itemKey: routeKey(r.origin, r.destination), data: r };
}

function aircraftFavorite(a: FavoriteAircraft): ProfileFavorite {
  return { kind: "aircraft", itemKey: a.icao24, data: a };
}

function toProfileWatched(w: WatchedFlight): ProfileWatched {
  return { flightNumber: w.flightNumber, flightDate: w.date, airport: w.airport, label: w.label };
}

/** The persist.ts save listener while signed in: sends what a saveList added and removed. */
function writeThrough(key: string, prev: unknown[], next: unknown[]): void {
  if (key === ROUTES_KEY) {
    syncFavorites(prev as FavoriteRoute[], next as FavoriteRoute[], routeFavorite);
  } else if (key === AIRCRAFT_KEY) {
    syncFavorites(prev as FavoriteAircraft[], next as FavoriteAircraft[], aircraftFavorite);
  } else if (key === WATCHED_KEY) {
    const { added, removed } = diff(prev as WatchedFlight[], next as WatchedFlight[], watchKey);
    for (const w of added) void send("PUT", "/api/profile/watched", toProfileWatched(w));
    for (const w of removed) {
      const q = new URLSearchParams({ flightNumber: w.flightNumber, flightDate: w.date, airport: w.airport });
      void send("DELETE", `/api/profile/watched?${q}`);
    }
  }
}

function syncFavorites<T>(prev: T[], next: T[], toProfile: (item: T) => ProfileFavorite): void {
  const { added, removed } = diff(prev, next, (item) => toProfile(item).itemKey);
  for (const item of added) void send("PUT", "/api/profile/favorite", toProfile(item));
  for (const item of removed) {
    const { kind, itemKey } = toProfile(item);
    void send("DELETE", `/api/profile/favorite?${new URLSearchParams({ kind, itemKey })}`);
  }
}

/** Items whose key is only in `next` (added) or only in `prev` (removed). */
function diff<T>(prev: T[], next: T[], key: (item: T) => string): { added: T[]; removed: T[] } {
  const before = new Set(prev.map(key));
  const after = new Set(next.map(key));
  return {
    added: next.filter((item) => !before.has(key(item))),
    removed: prev.filter((item) => !after.has(key(item))),
  };
}

/** A profile request, parsed; null for anything but a 2xx whose body holds the two lists. */
async function requestSnapshot(method: string, url: string, body?: unknown): Promise<ProfileSnapshot | null> {
  const res = await send(method, url, body);
  if (!res?.ok) return null;
  try {
    const json = (await res.json()) as ProfileSnapshot;
    return Array.isArray(json?.favorites) && Array.isArray(json?.watched) ? json : null;
  } catch {
    return null;
  }
}

/** Sends one request with the CSRF header; a 401 means the session is gone. Never throws. */
async function send(method: string, url: string, body?: unknown): Promise<Response | null> {
  const headers: Record<string, string> = {};
  const token = xsrfToken();
  if (method !== "GET" && token) headers["X-XSRF-TOKEN"] = token;
  if (body !== undefined) headers["Content-Type"] = "application/json";
  try {
    const res = await fetch(url, {
      method,
      headers,
      credentials: "same-origin",
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (res.status === 401) signOut();
    return res;
  } catch {
    return null;
  }
}

/** The XSRF-TOKEN cookie Spring Security's SPA CSRF handler sets for the page to echo. */
function xsrfToken(): string | null {
  try {
    for (const part of document.cookie.split("; ")) {
      if (part.startsWith("XSRF-TOKEN=")) return decodeURIComponent(part.slice("XSRF-TOKEN=".length));
    }
  } catch {
    // no cookie access: send without, and the server answers 403
  }
  return null;
}
