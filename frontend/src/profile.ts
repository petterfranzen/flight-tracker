/**
 * Optional sign-in, the sync core (section9-hq #261 steps 6a and 6b, design
 * #84 §3). The UI is ui/profileMenu.ts (step 7).
 *
 * - Signed out (no session, the profile flag off, the endpoints absent): the
 *   app works exactly as before, from localStorage (persist.ts). The one request on load is fetchProviders()'s
 *   GET /api/auth/providers, a 200 {"enabled":false} with the flag off; the UI
 *   (ui/profileMenu.ts) calls initProfile() only when it lists a provider.
 * - Signed in: GET /api/profile answers 200. On the first sign-in in this
 *   browser the local lists are union-merged with the profile through
 *   POST /api/profile/merge, and the merged lists replace the local ones.
 *   After that the server is the source of truth: each load adopts its lists.
 *   A merge the server refuses (400, 409 at a cap, 413) keeps the session
 *   and the local lists, sets no marker, and is tried again on the next load.
 * - Write-through: while signed in, every favourite or watched add/remove is
 *   also sent as PUT/DELETE /api/profile/favorite|watched with the
 *   X-XSRF-TOKEN header. localStorage stays the cache the UI renders from.
 * - Offline queue: every write goes through a queue in localStorage, sent one
 *   at a time in order. Ops on the same item (kind + itemKey) coalesce to the
 *   last one. A network error or 5xx leaves the queue as it is, to replay on
 *   the `online` event or the next initProfile(). A 401 (session gone)
 *   switches back to signed out and clears the queue; any other 4xx drops
 *   that one op.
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
/** Writes not yet accepted by the server, oldest first. */
const QUEUE_KEY = "flighttracker:profileQueue";

/** A merge answered with one of these keeps the session; the merge is retried on the next load. */
const MERGE_REFUSED = [400, 409, 413];

/** One queued write. `item` is "favorite|<kind>|<itemKey>" or "watched|<watchKey>": the coalescing key. */
interface QueuedWrite {
  item: string;
  method: "PUT" | "DELETE";
  url: string;
  body?: unknown;
  /** Unique per op, across tabs: tells a newer op on the same item from the one being sent. */
  id: string;
}

let signedIn = false;
let provider: string | null = null;
let flushing = false;
/** A flush was asked for while one was running: run again when it ends. */
let flushAgain = false;
let listening = false;
let retryTimer: number | undefined;

const RETRY_MS = 60_000;

export function isSignedIn(): boolean {
  return signedIn;
}

/**
 * GET /api/auth/providers: the sign-in providers the server has configured
 * ("google", "github"), or none when sign-in is off or the answer is unusable.
 */
export async function fetchProviders(): Promise<string[]> {
  try {
    const res = await fetch("/api/auth/providers", { credentials: "same-origin" });
    if (!res.ok) return [];
    const body = (await res.json()) as { enabled?: unknown; providers?: unknown };
    if (body?.enabled !== true || !Array.isArray(body.providers)) return [];
    return body.providers.filter((p): p is string => typeof p === "string");
  } catch {
    return [];
  }
}

/** The provider of the signed-in profile ("google", "github"), or null. */
export function signedInProvider(): string | null {
  return signedIn ? provider : null;
}

/** POST /api/auth/logout. True once the session is gone here (a 401 counts); the local lists stay. */
export function signOutRemote(): Promise<boolean> {
  return endSession("POST", "/api/auth/logout");
}

/** DELETE /api/profile: the server rows go; the lists saved in this browser stay. */
export function deleteAccount(): Promise<boolean> {
  return endSession("DELETE", "/api/profile");
}

async function endSession(method: string, url: string): Promise<boolean> {
  const res = await send(method, url);
  if (!res || (!res.ok && res.status !== 401)) return false;
  signOut();
  return true;
}

/**
 * Detects the session and syncs the lists. Resolves true when signed in.
 * Any answer but a 2xx with lists (401, 404, the flag-off 503, a network
 * error) leaves the app signed out with the local lists untouched.
 */
export async function initProfile(): Promise<boolean> {
  setSignedOut();
  const res = await send("GET", "/api/profile");
  const profile = await snapshotOf(res);
  if (!profile) return false;
  provider = profile.provider ?? null;
  let lists: ProfileSnapshot | null = profile;
  if (!hasMerged()) {
    const res = await send("POST", "/api/profile/merge", localSnapshot());
    if (res && MERGE_REFUSED.includes(res.status)) {
      // Signed in, but the server would not take the local lists (a 409 is a
      // size cap): keep them as the cache and merge again next load.
      lists = null;
    } else {
      // Anything else that is not a snapshot, the endpoint missing (404)
      // included, is "not signed in".
      lists = await snapshotOf(res);
      if (!lists) return false;
      writeMarker(true);
    }
  }
  // Writes still queued (offline, or a 5xx, before this load) are newer than
  // the server's lists: apply them on top so the cache keeps them until replayed.
  if (lists) adopt(withQueued(lists));
  signedIn = true;
  setSaveListener(writeThrough);
  if (!listening) {
    listening = true;
    window.addEventListener("online", () => void flush());
  }
  void flush();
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
  saveQueue([]);
}

function loadQueue(): QueuedWrite[] {
  try {
    const parsed = JSON.parse(localStorage.getItem(QUEUE_KEY) ?? "[]");
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function saveQueue(queue: QueuedWrite[]): void {
  try {
    if (queue.length) localStorage.setItem(QUEUE_KEY, JSON.stringify(queue));
    else localStorage.removeItem(QUEUE_KEY);
  } catch {
    // best-effort, like persist.ts
  }
}

/** Queues one write, replacing any queued op on the same item, then sends what is queued. */
function enqueue(item: string, method: "PUT" | "DELETE", url: string, body?: unknown): void {
  const queue = loadQueue().filter((w) => w.item !== item);
  // Read fresh from localStorage above, so another tab's newer ops are kept.
  queue.push({ item, method, url, body, id: `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}` });
  saveQueue(queue);
  void flush();
}

/** The server's lists with the queued writes applied, in order. */
function withQueued(snapshot: ProfileSnapshot): ProfileSnapshot {
  let favorites = snapshot.favorites ?? [];
  let watched = snapshot.watched ?? [];
  for (const op of loadQueue()) {
    if (op.item.startsWith("favorite|")) {
      favorites = favorites.filter((f) => `favorite|${f.kind}|${f.itemKey}` !== op.item);
      if (op.method === "PUT") favorites = [...favorites, op.body as ProfileFavorite];
    } else {
      watched = watched.filter((w) => `watched|${watchKey({ ...w, date: w.flightDate })}` !== op.item);
      if (op.method === "PUT") watched = [...watched, op.body as ProfileWatched];
    }
  }
  return { ...snapshot, favorites, watched };
}

/**
 * Sends the queued writes one at a time, oldest first, until the queue is
 * empty or the network fails. A 5xx or network error stops the replay at that
 * op; later writes stay queued behind it and go on the next `online` or load.
 * A 429 stops it too, and the replay goes on by itself a minute later.
 */
async function flush(): Promise<void> {
  if (flushing) {
    flushAgain = true;
    return;
  }
  flushing = true;
  try {
    while (signedIn) {
      const op = loadQueue()[0];
      if (!op) return;
      const res = await send(op.method, op.url, op.body);
      // Offline or a server error: keep it for the `online` event or the next load.
      if (!res || res.status >= 500) return;
      if (res.status === 429) {
        retryLater();
        return;
      }
      // send() handled a 401 (signed out, queue cleared).
      if (res.status === 401) return;
      if (!res.ok) console.warn(`profile: ${op.method} ${op.url} answered ${res.status}; dropped`);
      // Remove the op just sent, unless a newer op on the same item replaced it meanwhile.
      saveQueue(loadQueue().filter((w) => w.id !== op.id));
    }
  } finally {
    flushing = false;
    if (flushAgain) {
      flushAgain = false;
      void flush();
    }
  }
}

/** One pending retry at a time; the server's allowance is per minute. */
function retryLater(): void {
  if (retryTimer !== undefined) return;
  retryTimer = window.setTimeout(() => {
    retryTimer = undefined;
    void flush();
  }, RETRY_MS);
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
    for (const w of added) enqueue(`watched|${watchKey(w)}`, "PUT", "/api/profile/watched", toProfileWatched(w));
    for (const w of removed) {
      const q = new URLSearchParams({ flightNumber: w.flightNumber, flightDate: w.date, airport: w.airport });
      enqueue(`watched|${watchKey(w)}`, "DELETE", `/api/profile/watched?${q}`);
    }
  }
}

function syncFavorites<T>(prev: T[], next: T[], toProfile: (item: T) => ProfileFavorite): void {
  const { added, removed } = diff(prev, next, (item) => toProfile(item).itemKey);
  for (const item of added) {
    const fav = toProfile(item);
    enqueue(`favorite|${fav.kind}|${fav.itemKey}`, "PUT", "/api/profile/favorite", fav);
  }
  for (const item of removed) {
    const { kind, itemKey } = toProfile(item);
    enqueue(`favorite|${kind}|${itemKey}`, "DELETE", `/api/profile/favorite?${new URLSearchParams({ kind, itemKey })}`);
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

/** A profile answer, parsed; null for anything but a 2xx whose body holds the two lists. */
async function snapshotOf(res: Response | null): Promise<ProfileSnapshot | null> {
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
