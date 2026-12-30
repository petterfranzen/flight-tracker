/**
 * Shared client-side storage for favorites (routes and aircraft, see
 * favorites.ts) and watched flights (watchlist.ts), the cache of the signed-in
 * profile's lists, and for the last map view (ValueStore below). Nothing here
 * reaches the server by itself; profile.ts does that, through setSaveListener.
 *
 * The lists live in localStorage only. Earlier versions also copied each one
 * into a cookie, but a cookie goes along on every request and lists have no
 * natural size, so together they could outgrow what a server accepts.
 * retireListCookie() removes those cookies, after saving a list that only the
 * cookie still holds.
 *
 * Every access is wrapped — storage can throw (private browsing, disabled
 * site data, a storage quota) and a silent empty list is a better failure
 * mode for a favorites list than a broken map.
 */

/** Chrome caps cookie lifetime at 400 days; every current browser accepts this. */
const MAX_AGE_SECONDS = 400 * 24 * 60 * 60;

/** Cookie name for a storage key. Cookie names can't carry ":", so keys are flattened. */
export function cookieNameFor(key: string): string {
  return `ft_${key.replace(/[^A-Za-z0-9_-]/g, "_")}`;
}

/** Parses a stored JSON list. Returns null when absent, empty or not an array. */
export function parseList<T>(raw: string | null | undefined): T[] | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as T[]) : null;
  } catch {
    return null;
  }
}

function readLocal<T>(key: string): T[] | null {
  try {
    return parseList<T>(localStorage.getItem(key));
  } catch {
    return null;
  }
}

function writeLocal<T>(key: string, list: T[]): boolean {
  try {
    localStorage.setItem(key, JSON.stringify(list));
    return true;
  } catch {
    // best-effort — see module comment
    return false;
  }
}

function readCookie(name: string): string | null {
  const prefix = `${name}=`;
  try {
    for (const part of document.cookie.split("; ")) {
      if (part.startsWith(prefix)) {
        try {
          return decodeURIComponent(part.slice(prefix.length));
        } catch {
          return null;
        }
      }
    }
  } catch {
    // no document (e.g. a non-DOM context) — treat as no cookie
  }
  return null;
}

function writeCookie(name: string, value: string, maxAge = MAX_AGE_SECONDS): void {
  try {
    const secure = typeof location !== "undefined" && location.protocol === "https:" ? "; Secure" : "";
    document.cookie = `${name}=${encodeURIComponent(value)}; Path=/; SameSite=Lax; Max-Age=${maxAge}${secure}`;
  } catch {
    // best-effort — see module comment
  }
}

/**
 * Removes the cookie copy an earlier version wrote for this list. Called at
 * boot (main.ts), signed in or not. When localStorage has no usable list the
 * cookie's is moved there first; a present-but-empty one (the user removed
 * everything) is trusted as it is. If localStorage refuses the write, the
 * cookie is the only copy and stays.
 */
export function retireListCookie(key: string): void {
  const name = cookieNameFor(key);
  if (readLocal(key) === null) {
    const list = parseList(readCookie(name));
    if (list !== null) {
      writeLocal(key, list);
      if (readLocal(key) === null) return;
    }
  }
  writeCookie(name, "", 0);
}

/** Reads a list; [] when there is none. The cookie counts only where retireListCookie had to leave it. */
export function loadList<T>(key: string): T[] {
  return readLocal<T>(key) ?? parseList<T>(readCookie(cookieNameFor(key))) ?? [];
}

/**
 * Told about every saveList with the list's previous and next value. Only
 * profile.ts sets one, and only while signed in (its write-through).
 */
export type SaveListener = (key: string, prev: unknown[], next: unknown[]) => void;
let saveListener: SaveListener | null = null;

export function setSaveListener(listener: SaveListener | null): void {
  saveListener = listener;
}

/** Writes a list to localStorage. False when the browser refused it; the old list is then still there. */
export function saveList<T>(key: string, list: T[]): boolean {
  const listener = saveListener;
  const prev = listener ? (readLocal<T>(key) ?? []) : [];
  const stored = writeLocal(key, list);
  listener?.(key, prev, list);
  return stored;
}

/**
 * A single JSON value's store: localStorage is the primary copy and a
 * first-party cookie the second. Only for one small setting of a fixed size,
 * such as the last map view (map/savedView.ts): the cookie goes along on every
 * request.
 */
export class ValueStore<T> {
  constructor(private readonly key: string) {}

  /** The stored value, localStorage first and the cookie as the fallback; null when neither holds one. */
  load(): T | null {
    const cookieName = cookieNameFor(this.key);
    let raw: string | null = null;
    try {
      raw = localStorage.getItem(this.key) ?? readCookie(cookieName);
    } catch {
      raw = readCookie(cookieName);
    }
    if (raw === null) return null;
    try {
      return JSON.parse(raw) as T;
    } catch {
      return null;
    }
  }

  /** Writes the value to both stores: localStorage whole, the cookie as a copy. */
  save(value: T): void {
    const raw = JSON.stringify(value);
    try {
      localStorage.setItem(this.key, raw);
    } catch {
      // best-effort — see module comment
    }
    writeCookie(cookieNameFor(this.key), raw);
  }

  /** Removes the value from both stores. */
  remove(): void {
    try {
      localStorage.removeItem(this.key);
    } catch {
      // best-effort — see module comment
    }
    writeCookie(cookieNameFor(this.key), "", 0);
  }
}
