/**
 * Optional sign-in, the sync core (section9-hq #261 steps 6a and 6b, design
 * #84 §3). The UI is ui/profileMenu.ts (step 7).
 *
 * - The server does not offer sign-in (GET /api/auth/providers says
 *   {"enabled":false}): favourites and watched flights are for everyone and live
 *   in localStorage (persist.ts); no other profile request is sent. The last
 *   answer is remembered (OFFERED_KEY) for a load that gets none. Lists set
 *   aside earlier (LEFT_KEY) are shown again.
 * - It does, and nobody is signed in: no favourites and no watched flights
 *   (section9-hq #575). Lists saved before stay stored, unseen.
 * - Signed in: GET /api/profile answers 200 and its lists are shown. Lists this
 *   browser saved while nobody was signed in are set aside (LEFT_KEY), and the
 *   person is asked whether they belong in this account. A full account takes
 *   the newest that fit, and the rest stays set aside.
 *   The server is the source of truth: each load adopts its lists.
 * - This browser remembers that it has a session (SESSION_KEY), so a load whose
 *   requests fail still shows the cached lists and queues writes. Only a 401,
 *   a sign-out or a deleted account ends it. If the server stops offering
 *   sign-in meanwhile, the lists stay and changes wait until it does again.
 * - The profile cannot be read (a network error, 429, 5xx): isUnavailable() says
 *   so, and the read is tried again a minute later, on `online`, or when asked.
 * - Write-through: while signed in, every favourite or watched add/remove is
 *   also sent as PUT/DELETE /api/profile/favorite|watched with the
 *   X-XSRF-TOKEN header. localStorage stays the cache the UI renders from.
 * - Offline queue: every write goes through a queue in localStorage, sent one
 *   at a time in order. Ops on the same item (kind + itemKey) coalesce to the
 *   last one. A network error or 5xx leaves the queue as it is, to replay on
 *   the `online` event or the next initProfile(). Any 4xx but a 401, a 412
 *   or a 429 (sent again a minute later) drops that one op.
 * - Nothing is replaced before what it held is set aside. If the browser refuses
 *   to store that, the account is not opened (isStorageFull()) and all stays.
 * - The session ends: the account's lists leave localStorage. After a 401 (the
 *   session expired, or the account was deleted in another browser) the unsent
 *   adds are set aside in LEFT_KEY too. The next person to sign in here may be
 *   someone else, so what is there joins an account only when they say so
 *   (takeLeftovers), and until they answer it stays. A sign-out sends
 *   what is queued first, and drops it only when told to.
 * - Two people may use this browser, one after the other, with several tabs
 *   open. The server names each account by an opaque tag (TAG_KEY). An answer
 *   to a request made before the account here changed is not used, a write or a
 *   sign-out says which account it is for (the server refuses it, 412, in another's session),
 *   and a tag other than the stored one ends the old account's session here
 *   before the new one starts.
 */
import type { ProfileState } from "./state/appState";
import { AIRCRAFT_KEY, ROUTES_KEY, routeKey, type FavoriteAircraft, type FavoriteRoute } from "./favorites";
import { loadList, saveList, setSaveListener } from "./persist";
import { saveNotifyState } from "./notify/state";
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
  /** The account's opaque tag: the same for one account always, another for every other. */
  account?: string;
  favorites: ProfileFavorite[];
  watched: ProfileWatched[];
}

/** The provider of the session this browser has, as far as it knows; cleared when the session ends. */
const SESSION_KEY = "flighttracker:profileSession";
/** The tag of the account that session is for; set and cleared with SESSION_KEY. */
const TAG_KEY = "flighttracker:profileAccount";
/** The sign-in providers the server had the last time it said, comma-separated; empty when it offered no sign-in. */
const OFFERED_KEY = "flighttracker:signInOffered";
/** Lists no account has: saved before anybody signed in, or never sent before a session ended. A ProfileSnapshot. */
const LEFT_KEY = "flighttracker:profileLeft";
/** The sign-in last started in the iOS home-screen app: "<ms> <provider>"; see signInStarted(). */
const STARTED_KEY = "flighttracker:signInStarted";
/** Writes not yet accepted by the server, oldest first. */
const QUEUE_KEY = "flighttracker:profileQueue";

/** What an account holds at most: ProfileLimits.java. */
export const MAX_FAVORITES = 200;
export const MAX_WATCHED = 50;

const LIST_KEYS = [ROUTES_KEY, AIRCRAFT_KEY, WATCHED_KEY];

/** No answer by then counts as a failed request. */
const TIMEOUT_MS = 10_000;
/** After a 429 no change is sent for this long (the server's limit is per rolling minute); a failed read waits as long. */
const RETRY_MS = 60_000;
/** How long a started sign-in counts: the server forgets it after as long. */
const STARTED_MS = 10 * 60_000;

/** One queued write. `item` is "favorite|<kind>|<itemKey>" or "watched|<watchKey>": the coalescing key. */
interface QueuedWrite {
  item: string;
  method: "PUT" | "DELETE";
  url: string;
  body?: unknown;
  /** The tag of the account it was made in. */
  account?: string;
  /** Unique per op, across tabs: tells a newer op on the same item from the one being sent. */
  id: string;
}

/** What became of leftovers: in the account, only the newest because it is full, none for the same reason, or no answer. */
export type Taken = "done" | "part" | "full" | "failed";

let signedIn = false;
let provider: string | null = null;
/** The tag of the account whose lists this page shows. */
let account: string | null = null;
/** Counts the session changes other tabs made. */
let changes = 0;
/** The server refused a write as another account's: nothing more is sent until GET /api/profile has said whose session this is. */
let mismatch = false;
/** The server's sign-in providers, by its last answer. */
let offered = storedOffer();
/** The last profile read got no usable answer. */
let unavailable = false;
/** The account that was not opened, because the browser would not store what had to be set aside first. */
let notOpened: { tag: string | null } | null = null;
/** A sign-out or an account deletion is waiting for its answer. */
let ending = false;
/** Leftovers the person signed in to `account` wants in it: the running sync() merges them. */
let adding: { account: string | null; items: ProfileSnapshot; result: Taken } | null = null;
/** The leftovers from before the last signOutRemote(): not that person's to discard. */
let earlierLeftovers: ProfileSnapshot = { favorites: [], watched: [] };
/** The running initProfile(). No write is sent during it: one accepted after its GET would be missing from the lists it adopts. */
let syncing: Promise<boolean> | null = null;
let onChange: () => void = () => {};
let flushing: Promise<void> | null = null;
/** A flush was asked for while one was running: run again when it ends. */
let flushAgain = false;
let retryTimer: ReturnType<typeof setTimeout> | null = null;
let rereadTimer: ReturnType<typeof setTimeout> | null = null;

export function isSignedIn(): boolean {
  return signedIn;
}

/** The sign-in providers the server has, by the last answer it gave this browser; none while it offers no sign-in, or never answered. */
export function signInProviders(): string[] {
  return offered;
}

/** What the favourites and watched flights here are; see ProfileState. */
export function profileState(): ProfileState {
  if (hasSession()) return "signedIn";
  return offered.length > 0 ? "signedOut" : "local";
}

/** Whether the profile could not be read: the lists shown, if any, are this browser's copy. */
export function isUnavailable(): boolean {
  return unavailable;
}

/** Whether that is because this browser's storage is full: see notOpened. */
export function isStorageFull(): boolean {
  return notOpened !== null;
}

/** Called whenever the session starts or ends, or its lists were replaced by the server's. */
export function onProfileChange(listener: () => void): void {
  onChange = listener;
}

/** Whether this browser had a session last time it heard. */
export function hasSession(): boolean {
  return storedProvider() !== null;
}

/** Carries on with the session this browser knows of, from the cached lists, before the server has answered. */
export function resumeSession(): boolean {
  if (!signedIn && hasSession()) startSession(storedProvider(), storedTag());
  return signedIn;
}

/**
 * GET /api/auth/providers: the sign-in providers the server has configured
 * ("google", "github"), none when it does not offer sign-in, or null when there
 * was no usable answer.
 */
export async function fetchProviders(): Promise<string[] | null> {
  try {
    const res = await fetch("/api/auth/providers", { credentials: "same-origin", signal: timeout() });
    if (!res.ok) return null;
    const body = (await res.json()) as { enabled?: unknown; providers?: unknown };
    if (typeof body?.enabled !== "boolean") return null;
    offered = body.enabled && Array.isArray(body.providers) ? body.providers.filter((p): p is string => typeof p === "string") : [];
    if (offered.length === 0) showLeftovers();
    write(OFFERED_KEY, offered.join(","));
    return offered;
  } catch {
    return null;
  }
}

/** The tag of the account shown, "" if the server gave none, null when signed out. */
export function shownAccount(): string | null {
  return signedIn ? (account ?? "") : null;
}

/** The provider of the signed-in profile ("google", "github"), or null. */
export function signedInProvider(): string | null {
  return signedIn ? provider : null;
}

/**
 * Sends the queued writes, then POST /api/auth/logout. "done" once the session
 * is gone here (a 401 counts); "unsaved" when some writes could not be sent and
 * `discard` does not say to drop them; "changed" when somebody else turns out
 * to have signed in here since, and nobody was signed out. The session may turn
 * out to have ended already: isSignedIn() tells.
 */
export async function signOutRemote(discard = false): Promise<"done" | "unsaved" | "changed" | "failed"> {
  const who = account;
  const changedHands = () => who !== null && signedIn && account !== who;
  if (!discard) earlierLeftovers = leftovers();
  await syncing;
  if (changedHands()) return "changed";
  if (notOpened && !signedIn) return endSession("POST", "/api/auth/logout", notOpened.tag);
  if (!discard) {
    const queued = loadQueue().length > 0;
    // Nothing is sent while the account is unread, and the server may well be back.
    if (unavailable) await initProfile();
    if (changedHands()) return "changed";
    await flush();
    // A write refused as another account's: the sync it started finds out whose session this is.
    if (mismatch) await syncing;
    if (changedHands()) return "changed";
    // The per-flight notification settings name the account's flights.
    if (!signedIn) saveNotifyState({});
    if (loadQueue().length > 0 || (queued && !signedIn)) return "unsaved";
  }
  if (!signedIn) {
    if (discard) {
      const earlier = itemIds(earlierLeftovers);
      saveLeftovers(filterItems(leftovers(), (id) => earlier.has(id)));
      saveQueue([]);
    }
    return "done";
  }
  return endSession("POST", "/api/auth/logout", account);
}

/** DELETE /api/profile: the server rows go, and the account's lists here with them. Answers as signOutRemote() does. */
export async function deleteAccount(): Promise<"done" | "changed" | "failed"> {
  // The account shown now, whoever a running sync finds signed in.
  const who = account;
  await syncing;
  return endSession("DELETE", "/api/profile", who);
}

/** Ends the session on request: what is queued by now is dropped, and a change made while the server answers is set aside. */
async function endSession(method: "POST" | "DELETE", url: string, who: string | null): Promise<"done" | "changed" | "failed"> {
  // With no session here, what is queued is not this person's.
  const dropped = new Set(signedIn ? loadQueue().map((w) => w.id) : []);
  const asked = moment();
  // The session may be gone before this is answered: a write's 401 is then this one's to handle.
  ending = true;
  const res = await send(method, url, undefined, false, who);
  ending = false;
  // Somebody else has signed in here since, in another tab: what is stored is theirs.
  if (res?.status === 412 || (storedTag() !== null && outdated(asked))) {
    void initProfile();
    if (method === "POST" && res?.ok) return "done";
    return res?.status === 412 || storedTag() !== asked.tag ? "changed" : "failed";
  }
  // Signed out already will do for a sign-out, but nothing was deleted.
  if (res?.status === 401 && method === "DELETE") signOut();
  if (!res || (!res.ok && (res.status !== 401 || method === "DELETE"))) return "failed";
  saveQueue(loadQueue().filter((w) => !dropped.has(w.id)));
  saveNotifyState({});
  signOut();
  return "done";
}

/** How many of each kind are set aside in this browser because no account has them. */
export function leftoverCounts(): { aircraft: number; routes: number; watched: number } {
  const left = leftovers();
  const aircraft = left.favorites.filter((f) => f.kind === "aircraft").length;
  return { aircraft, routes: left.favorites.length - aircraft, watched: left.watched.length };
}

export function hasLeftovers(): boolean {
  const left = leftovers();
  return left.favorites.length + left.watched.length > 0;
}

/**
 * The signed-in person's answer about the leftovers: into this account, or
 * gone. What the account did not take stays set aside.
 */
export async function takeLeftovers(add: boolean): Promise<Taken> {
  await syncing;
  if (!signedIn) return add ? "failed" : "done";
  if (!add) {
    write(LEFT_KEY, null);
    onChange();
    return "done";
  }
  if (!hasLeftovers()) return "done";
  const asked = { account, items: leftovers(), result: "failed" as Taken };
  adding = asked;
  await initProfile();
  adding = null;
  return asked.result;
}

/**
 * Detects the session and syncs the lists. Resolves true when signed in.
 * A 401 is signed out. Any other answer but a 2xx with lists (404, the
 * flag-off 503, a network error) changes nothing: signed in with the cached
 * lists if this browser knows of a session, else signed out; isUnavailable()
 * tells when that is for want of an answer. Asks nothing while the server does
 * not offer sign-in.
 */
export function initProfile(): Promise<boolean> {
  if (offered.length === 0) return Promise.resolve(signedIn);
  syncing ??= sync().finally(() => {
    syncing = null;
    if (unavailable) rereadLater();
    if (!mismatch) void flush();
    onChange();
  });
  return syncing;
}

async function sync(): Promise<boolean> {
  // Again when the account here changed meanwhile; not for ever.
  for (let i = 0; i < 3; i++) {
    const done = await syncOnce();
    if (done !== null) return done;
    followStorage();
  }
  unavailable = true;
  return signedIn;
}

/** One pending read at a time. */
function rereadLater(): void {
  rereadTimer ??= setTimeout(() => {
    rereadTimer = null;
    if (unavailable) void initProfile();
  }, RETRY_MS);
}

/** One round of sync(); null when its answers are for an account that is no longer the one here. */
async function syncOnce(): Promise<boolean | null> {
  resumeSession();
  // A write already on its way may be accepted, and leave the queue, after the GET is answered.
  let queuedBefore = loadQueue();
  let asked = moment();
  const res = await send("GET", "/api/profile");
  const profile = await snapshotOf(res);
  const tag = profile?.account ?? null;
  if (outdated(asked, tag)) return null;
  unavailable = !profile && noAnswer(res);
  notOpened = null;
  if (!profile) return signedIn;
  mismatch = false;
  if (tag && storedTag() && tag !== storedTag()) {
    // Another person signed in over a session that never ended here.
    signOut();
    queuedBefore = [];
  }
  // Changes not known to be this account's are never sent to it.
  const mine = (w: QueuedWrite): boolean => (w.account ?? null) === tag;
  const others = loadQueue().filter((w) => !mine(w));
  if (!setAside(others)) return leaveUnopened(tag);
  queuedBefore = queuedBefore.filter(mine);
  // Nobody was signed in here: what is stored is this browser's own, for the person to answer for.
  if (!hasSession() && !saveLeftovers(union(leftovers(), localSnapshot()))) return leaveUnopened(tag);
  let lists: ProfileSnapshot = profile;
  // Only the leftovers: the lists here may hold what was removed elsewhere since.
  // Refused or unanswered, they stay set aside, and the server's lists are used all the same.
  if (adding && adding.account === tag) {
    const { items, has, all } = newestThatFit(adding.items, union(profile, withQueued(NOTHING, loadQueue())));
    const ids = itemIds(items);
    let merged: ProfileSnapshot | null = null;
    if (ids.size > 0) {
      asked = moment();
      const res = await send("POST", "/api/profile/merge", items, true, tag);
      merged = await snapshotOf(res);
      if (res?.status === 401 || res?.status === 412 || outdated(asked, tag)) return null;
    }
    if (merged || ids.size === 0) {
      saveLeftovers(filterItems(leftovers(), (id) => !ids.has(id) && !has.has(id)));
      adding.result = all ? "done" : ids.size > 0 ? "part" : "full";
      lists = merged ?? lists;
    }
  }
  // Writes still queued (offline, or a 5xx, before this load) are newer than
  // the server's lists: apply them on top so the cache keeps them until replayed.
  setSaveListener(null);
  if (!adopt(withQueued(lists, [...queuedBefore, ...loadQueue()]))) {
    // Whatever was here is set aside or in the account. A list half replaced must not pass for this account's.
    if (hasSession()) setSaveListener(writeThrough);
    else adopt(NOTHING);
    return leaveUnopened(tag);
  }
  startSession(profile.provider ?? null, tag);
  return true;
}

/** The account cannot be opened without losing what is stored here: everything stays as it is, and it is tried again later. */
function leaveUnopened(tag: string | null): boolean {
  unavailable = true;
  notOpened = { tag };
  return signedIn;
}

/**
 * What of `left` an account holding `held` has not and has room for, the
 * newest first in line; `has` is what it has already, `all` whether nothing
 * stays behind. A list's newest is at its end, but routes and
 * aircraft are separate lists with no times in them: they take turns.
 */
function newestThatFit(left: ProfileSnapshot, held: ProfileSnapshot): { items: ProfileSnapshot; has: Set<string>; all: boolean } {
  const has = itemIds(held);
  const fresh = filterItems(left, (id) => !has.has(id));
  const newest = (kind: ProfileFavorite["kind"]) => fresh.favorites.filter((f) => f.kind === kind).reverse();
  const [routes, aircraft] = [newest("route"), newest("aircraft")];
  const turns = fresh.favorites.flatMap((_, i) => [...routes.slice(i, i + 1), ...aircraft.slice(i, i + 1)]);
  const favorites = turns.slice(0, Math.max(0, MAX_FAVORITES - held.favorites.length));
  const watched = [...fresh.watched].reverse().slice(0, Math.max(0, MAX_WATCHED - held.watched.length));
  const fits = itemIds({ favorites, watched });
  return {
    items: filterItems(fresh, (id) => fits.has(id)),
    has,
    all: fits.size === fresh.favorites.length + fresh.watched.length,
  };
}

/**
 * Sign-in is off, so nobody can be asked about the leftovers: they are shown
 * with the lists here. With no session those are this browser's own, and the
 * leftovers join them. The lists of a known session are the account's cache:
 * there the leftovers stay set aside too, for the question to come back.
 */
function showLeftovers(): void {
  if (!hasLeftovers()) return;
  setSaveListener(null);
  const stored = adopt(union(localSnapshot(), leftovers()));
  if (signedIn) setSaveListener(writeThrough);
  else if (stored && !hasSession()) write(LEFT_KEY, null);
}

function startSession(id: string | null, tag: string | null): void {
  signedIn = true;
  provider = id;
  account = tag;
  // The tag first: another tab takes the session up when it sees SESSION_KEY.
  write(TAG_KEY, tag);
  write(SESSION_KEY, id ?? "");
  write(STARTED_KEY, null);
  setSaveListener(writeThrough);
}

/** Follows what other tabs do to the session and the lists, or hear about sign-in. Call once. */
export function followOtherTabs(): void {
  window.addEventListener("online", () => void (unavailable ? initProfile() : flush()));
  window.addEventListener("storage", (e) => {
    // Another tab changed a list: take that in, or this tab's next change would undo it.
    if (signedIn && hasSession() && e.key !== null && LIST_KEYS.includes(e.key)) return onChange();
    if (e.key === OFFERED_KEY) {
      offered = storedOffer();
      onChange();
      return void initProfile();
    }
    // It signed out or in (or the site's data was cleared): so does this one.
    if (e.key !== null && e.key !== SESSION_KEY && e.key !== TAG_KEY) return;
    changes++;
    if (followStorage()) void initProfile();
  });
  // Back from the browser's page cache, which gets no storage events: everything on it may be old.
  window.addEventListener("pageshow", (e) => {
    if (!e.persisted) return;
    changes++;
    offered = storedOffer();
    followStorage();
    onChange();
    void initProfile();
  });
}

/** Makes this page's session the stored one. True when that is a session this page did not have. */
function followStorage(): boolean {
  if (signedIn && hasSession() && storedTag() === account) return false;
  const had = signedIn;
  setSignedOut();
  const resumed = resumeSession();
  if (had || resumed) onChange();
  return resumed;
}

function storedTag(): string | null {
  try {
    return localStorage.getItem(TAG_KEY);
  } catch {
    return null;
  }
}

/** Whose session this browser has right now; for outdated(). */
function moment(): { tag: string | null; changes: number } {
  return { tag: storedTag(), changes };
}

/** Whether a failed read says nothing about the session: no answer, an unusable 2xx, 429 or 5xx. */
function noAnswer(res: Response | null): boolean {
  return !res || res.ok || res.status === 429 || res.status >= 500;
}

/** Whether the session changed since `asked`, so that an answer must not be used, unless it is for the account here now. */
function outdated(asked: { tag: string | null; changes: number }, answerTag: string | null = null): boolean {
  const now = storedTag();
  return (asked.tag !== now || asked.changes !== changes) && (answerTag === null || answerTag !== now);
}

function storedProvider(): string | null {
  try {
    return localStorage.getItem(SESSION_KEY);
  } catch {
    return null;
  }
}

function storedOffer(): string[] {
  try {
    return (localStorage.getItem(OFFERED_KEY) ?? "").split(",").filter(Boolean);
  } catch {
    return [];
  }
}

function setSignedOut(): void {
  signedIn = false;
  unavailable = false;
  notOpened = null;
  account = null;
  setSaveListener(null);
}

/**
 * The session is gone, and the account's lists with it; what the account never
 * got is set aside. With no session to end, as on every signed-out load, the
 * lists here are this browser's own and stay.
 */
function signOut(): void {
  const hadSession = signedIn || hasSession();
  setSignedOut();
  if (hadSession) {
    // The server has these. Gone first, they make room for what it has not.
    adopt(NOTHING);
    // The per-flight notification settings name the account's flights.
    saveNotifyState({});
  }
  // What cannot be set aside stays queued: it goes to nobody but the account it is for.
  setAside(loadQueue());
  // The session first: another tab that finds one here, with or without a tag, takes it up again.
  write(SESSION_KEY, null);
  write(TAG_KEY, null);
  onChange();
}

const NOTHING: ProfileSnapshot = { favorites: [], watched: [] };

/** An item's id, as in QueuedWrite.item. */
const favoriteId = (f: ProfileFavorite): string => `favorite|${f.kind}|${f.itemKey}`;
const watchedId = (w: ProfileWatched): string => `watched|${watchKey({ ...w, date: w.flightDate })}`;

function filterItems(s: ProfileSnapshot, keep: (id: string) => boolean): ProfileSnapshot {
  return { favorites: s.favorites.filter((f) => keep(favoriteId(f))), watched: s.watched.filter((w) => keep(watchedId(w))) };
}

function itemIds(s: ProfileSnapshot): Set<string> {
  return new Set([...s.favorites.map(favoriteId), ...s.watched.map(watchedId)]);
}

/** `a`, then what only `b` has. */
function union(a: ProfileSnapshot, b: ProfileSnapshot): ProfileSnapshot {
  const has = itemIds(a);
  const more = filterItems(b, (id) => !has.has(id));
  return { favorites: [...a.favorites, ...more.favorites], watched: [...a.watched, ...more.watched] };
}

function leftovers(): ProfileSnapshot {
  const left = read<ProfileSnapshot>(LEFT_KEY);
  return Array.isArray(left?.favorites) && Array.isArray(left?.watched) ? left : NOTHING;
}

/** False when the browser refused to store them; what was set aside before is then still there. */
function saveLeftovers(left: ProfileSnapshot): boolean {
  if (left.favorites.length + left.watched.length > 0) return write(LEFT_KEY, JSON.stringify(left));
  write(LEFT_KEY, null);
  return true;
}

/** Moves queued writes to the leftovers (a removal is dropped). False, and they stay queued, when the browser refuses that. */
function setAside(ops: QueuedWrite[]): boolean {
  if (ops.length === 0) return true;
  if (!saveLeftovers(union(leftovers(), withQueued(NOTHING, ops)))) return false;
  const ids = new Set(ops.map((w) => w.id));
  saveQueue(loadQueue().filter((w) => !ids.has(w.id)));
  return true;
}

function read<T>(key: string): T | null {
  try {
    return JSON.parse(localStorage.getItem(key) ?? "null") as T | null;
  } catch {
    return null;
  }
}

/** Stores a string, or removes the key for null. False when the browser refused; the old value is then still there. */
function write(key: string, value: string | null): boolean {
  try {
    if (value === null) localStorage.removeItem(key);
    else localStorage.setItem(key, value);
    return true;
  } catch {
    // best-effort, like persist.ts
    return false;
  }
}

function loadQueue(): QueuedWrite[] {
  const queue = read<QueuedWrite[]>(QUEUE_KEY);
  return Array.isArray(queue) ? queue : [];
}

function saveQueue(queue: QueuedWrite[]): void {
  write(QUEUE_KEY, queue.length ? JSON.stringify(queue) : null);
}

/** Queues one write, replacing any queued op on the same item, then sends what is queued. */
function enqueue(item: string, method: "PUT" | "DELETE", url: string, body?: unknown): void {
  const queue = loadQueue().filter((w) => w.item !== item);
  // Read fresh from localStorage above, so another tab's newer ops are kept.
  queue.push({ item, method, url, body, account: account ?? undefined, id: `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}` });
  saveQueue(queue);
  // With sign-in off a leftover is on screen like any other: removed there, it is answered for.
  if (method === "DELETE" && offered.length === 0) saveLeftovers(filterItems(leftovers(), (id) => id !== item));
  void flush();
}

/** The server's lists with the queued writes applied, in order. */
function withQueued(snapshot: ProfileSnapshot, queue: QueuedWrite[]): ProfileSnapshot {
  let favorites = snapshot.favorites ?? [];
  let watched = snapshot.watched ?? [];
  for (const op of queue) {
    if (op.item.startsWith("favorite|")) {
      favorites = favorites.filter((f) => favoriteId(f) !== op.item);
      if (op.method === "PUT") favorites = [...favorites, op.body as ProfileFavorite];
    } else {
      watched = watched.filter((w) => watchedId(w) !== op.item);
      if (op.method === "PUT") watched = [...watched, op.body as ProfileWatched];
    }
  }
  return { ...snapshot, favorites, watched };
}

/**
 * Sends the queued writes one at a time, oldest first, until the queue is
 * empty or the network fails. A 5xx or network error stops the replay at that
 * op; later writes stay queued behind it and go on the next `online` or load.
 * A 429 stops it too, and it goes on by itself after RETRY_MS, not before.
 */
function flush(): Promise<void> {
  if (flushing) {
    flushAgain = true;
    return flushing;
  }
  flushing = (async () => {
    do {
      flushAgain = false;
      await sendQueued();
    } while (flushAgain);
    flushing = null;
  })();
  return flushing;
}

async function sendQueued(): Promise<void> {
  // Not while the account is unread: whose session it is comes first.
  while (signedIn && offered.length > 0 && !unavailable && !syncing && !retryTimer && !mismatch) {
    const op = loadQueue()[0];
    if (!op) return;
    const res = await send(op.method, op.url, op.body, true, op.account);
    // Offline or a server error: keep it for the `online` event or the next load.
    if (!res || res.status >= 500) return;
    if (res.status === 429) {
      retryTimer = setTimeout(() => {
        retryTimer = null;
        void flush();
      }, RETRY_MS);
      return;
    }
    // The session is another account's: find out whose, which sets this account's changes aside.
    if (res.status === 412) {
      mismatch = true;
      void initProfile();
      return;
    }
    // send() handled a 401 (signed out, queue cleared).
    if (res.status === 401) return;
    if (!res.ok) console.warn(`profile: ${op.method} ${op.url} answered ${res.status}; dropped`);
    // Remove the op just sent, unless a newer op on the same item replaced it meanwhile.
    saveQueue(loadQueue().filter((w) => w.id !== op.id));
  }
}

function localSnapshot(): ProfileSnapshot {
  const routes = loadList<FavoriteRoute>(ROUTES_KEY).map(routeFavorite);
  const aircraft = loadList<FavoriteAircraft>(AIRCRAFT_KEY).map(aircraftFavorite);
  return { favorites: [...routes, ...aircraft], watched: loadList<WatchedFlight>(WATCHED_KEY).map(toProfileWatched) };
}

/** Replaces the local lists. Runs with no write-through listener set, so it sends nothing. False when the browser refused any of them. */
function adopt(snapshot: ProfileSnapshot): boolean {
  const favorites = snapshot.favorites ?? [];
  const watched = (snapshot.watched ?? []).map((w): WatchedFlight => ({
    flightNumber: w.flightNumber,
    date: w.flightDate,
    airport: w.airport,
    label: w.label ?? "",
  }));
  return [
    saveList(ROUTES_KEY, favorites.filter((f) => f.kind === "route").map((f) => f.data as FavoriteRoute)),
    saveList(AIRCRAFT_KEY, favorites.filter((f) => f.kind === "aircraft").map((f) => f.data as FavoriteAircraft)),
    saveList(WATCHED_KEY, watched),
  ].every(Boolean);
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
  if (storedTag() !== account) {
    // Another tab's sign-in that this one has not heard of yet: `next` is the
    // old account's list, so put the new one's back.
    setSaveListener(null);
    saveList(key, prev);
    if (followStorage()) void initProfile();
    return;
  }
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

/** Aborts a request, its body included, after TIMEOUT_MS; harmless once it is done. */
function timeout(): AbortSignal {
  const controller = new AbortController();
  setTimeout(() => controller.abort(), TIMEOUT_MS);
  return controller.signal;
}

/**
 * Sends one request with the CSRF header, naming the account it is for when
 * `tag` is given. A 401 means the session is gone, and ends it here unless told
 * not to; one for a session that is no longer the one here is no answer. Never throws.
 */
async function send(method: string, url: string, body?: unknown, endOn401 = true, tag?: string | null): Promise<Response | null> {
  const asked = moment();
  const headers: Record<string, string> = {};
  const token = xsrfToken();
  if (method !== "GET" && token) headers["X-XSRF-TOKEN"] = token;
  if (tag) headers["X-Profile-Account"] = tag;
  if (body !== undefined) headers["Content-Type"] = "application/json";
  try {
    const res = await fetch(url, {
      method,
      headers,
      credentials: "same-origin",
      signal: timeout(),
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (res.status === 401 && endOn401 && !ending) {
      if (outdated(asked)) return null;
      signOut();
    }
    return res;
  } catch {
    return null;
  }
}

/** Remembers that a sign-in with this provider was started here; null forgets it. */
export function markSignInStarted(provider: string | null): void {
  write(STARTED_KEY, provider && `${Date.now()} ${provider}`);
}

/** The provider of a sign-in started here in the last minutes that has not signed anybody in; else null. */
export function signInStarted(): string | null {
  let started: string | null = null;
  try {
    started = localStorage.getItem(STARTED_KEY);
  } catch {
    // no storage: not remembered
  }
  const [at, provider] = (started ?? "").split(" ");
  const age = Date.now() - Number(at);
  return provider && !signedIn && age >= 0 && age < STARTED_MS ? provider : null;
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
