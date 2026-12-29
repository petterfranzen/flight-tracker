import type { AppStore } from "../state/appState";

/**
 * The flight whose details were open, remembered in this browser's
 * localStorage so the next visit can offer it (ui/flightResume.ts): which
 * plane, its callsign and when, never a position. Closing the details
 * forgets it, and so does a day.
 */
export const LAST_FLIGHT_KEY = "flighttracker:lastFlight";

const MAX_AGE_MS = 24 * 60 * 60 * 1000;
/** While a flight stays open its time is refreshed this often, not on every position. */
const TOUCH_MS = 5 * 60 * 1000;

export interface LastFlight {
  icao24: string;
  callsign: string;
  savedAt: number;
}

function isLastFlight(v: unknown): v is LastFlight {
  const f = v as LastFlight | null;
  return typeof f === "object" && f !== null && /^[0-9a-f]{6}$/i.test(f.icao24) && typeof f.callsign === "string" && typeof f.savedAt === "number";
}

export function loadLastFlight(now = Date.now()): LastFlight | null {
  try {
    const f: unknown = JSON.parse(localStorage.getItem(LAST_FLIGHT_KEY) ?? "null");
    return isLastFlight(f) && now - f.savedAt < MAX_AGE_MS ? f : null;
  } catch {
    return null;
  }
}

export function forgetLastFlight(): void {
  try {
    localStorage.removeItem(LAST_FLIGHT_KEY);
  } catch {
    // no storage: nothing was kept
  }
}

function save(f: LastFlight): void {
  try {
    localStorage.setItem(LAST_FLIGHT_KEY, JSON.stringify(f));
  } catch {
    // no storage: nothing to offer next time
  }
}

/** Keeps the stored flight in step with the selection. */
export function mountLastFlight(store: AppStore): void {
  let saved: LastFlight | null = null;
  store.subscribe("selectedId", (id) => {
    if (id !== null) return;
    saved = null;
    forgetLastFlight();
  });
  store.subscribe("selectedPos", (pos) => {
    if (!pos || pos.icao24 !== store.get("selectedId")) return;
    const next = { icao24: pos.icao24, callsign: pos.callsign?.trim() ?? "", savedAt: Date.now() };
    if (saved && saved.icao24 === next.icao24 && saved.callsign === next.callsign && next.savedAt - saved.savedAt < TOUCH_MS) return;
    saved = next;
    save(next);
  });
}
