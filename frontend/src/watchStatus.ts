/**
 * The watched-flight status rules (section9-hq#535): what to say under a
 * watched flight that is not airborne, whether an old one is "finished", and
 * when one drops out of the list on its own.
 *
 * The schedule row's `status` is Swedavia's own English string, so these are
 * matched case-insensitively and any code we do not know keeps its own text
 * rather than being guessed at. Pure functions over a row plus a `nowMs`, so
 * the age rules are unit-testable without a clock.
 */
import type { ScheduledFlight } from "./api/flightApi";
import { watchKey, type WatchedFlight } from "./watchlist";

/** Still at the gate: nothing has left yet. */
const BEFORE_DEPARTURE = new Set(["scheduled", "flight plan filed", "sequenced"]);
/** Off the ground, though a live position may not be known. */
const DEPARTED = new Set(["departed", "active"]);
/** Down: "landed HH:MM" when a time is known. */
const LANDED = new Set(["landed"]);
/** Shown as themselves: cancelled/deleted/diverted. */
const CLOSED = new Set(["cancelled", "canceled", "deleted", "diverted"]);
/** A past-day flight in one of these is over: the row reads "finished". */
const FINISHED = new Set(["landed", "departed", "cancelled", "canceled", "deleted"]);

const DAY_MS = 86_400_000;
/** A finished watch is dropped this long after its best-known time. */
export const REMOVE_AFTER_MS = DAY_MS;
/** A watch with no status at all is dropped once it is this many days old. */
export const STALE_NO_STATUS_DAYS = 2;

/** What the board's status adds once the plane itself is known: nothing when it only says where the plane is. */
export function boardRemark(status: string | null): string | null {
  const s = norm(status);
  return s === "" || BEFORE_DEPARTURE.has(s) || DEPARTED.has(s) || LANDED.has(s) ? null : status;
}

/** "landed 12:04" when the board says so, "landed" without a time; null when it doesn't. */
export function landedText(row: ScheduledFlight | null): string | null {
  if (!LANDED.has(norm(row?.status))) return null;
  const time = timeOf(bestKnownTime(row));
  return time ? `landed ${time}` : "landed";
}

const norm = (status: string | null | undefined): string => (status ?? "").trim().toLowerCase();

/** The instant a watched flight's row is best known to be (actual, else estimated, else scheduled). */
export function bestKnownTime(row: ScheduledFlight | null): string | null {
  return row?.actual ?? row?.estimated ?? row?.scheduled ?? null;
}

function timeOf(iso: string | null): string | null {
  if (!iso) return null;
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return null;
  return new Date(t).toLocaleTimeString("sv-SE", { hour: "2-digit", minute: "2-digit", timeZone: "Europe/Stockholm" });
}

/** The Swedish local calendar date (yyyy-MM-dd) of an instant -- the watch list's own day. */
export function localDate(ms: number = Date.now()): string {
  return new Date(ms).toLocaleDateString("sv-SE", { timeZone: "Europe/Stockholm" });
}

/** Whole days between two yyyy-MM-dd dates (date is the earlier one). */
export function daysPast(date: string, today: string): number {
  const a = Date.parse(`${date}T00:00:00Z`);
  const b = Date.parse(`${today}T00:00:00Z`);
  if (Number.isNaN(a) || Number.isNaN(b)) return 0;
  return Math.round((b - a) / DAY_MS);
}

/**
 * The line under a watched flight without a known plane (#535 rule 1). "not airborne
 * yet" only before departure; a departed/active flight with no live aircraft
 * says so; a landed one gives its time; cancelled/deleted/diverted show the
 * status alone. An unknown status also shows just its own text.
 */
export function watchDetail(row: ScheduledFlight | null): string {
  const status = norm(row?.status);
  const text = (row?.status ?? "").trim();
  if (status === "") return "not airborne yet";
  const landed = landedText(row);
  if (landed) return landed;
  if (DEPARTED.has(status)) return "no live position";
  if (CLOSED.has(status)) return text;
  if (BEFORE_DEPARTURE.has(status)) return "not airborne yet";
  return text;
}

/** A watched flight from a day before today whose status is over: the row is "finished" (dimmed). */
export function isFinished(w: WatchedFlight, row: ScheduledFlight | null, today: string = localDate()): boolean {
  if (!(w.date < today)) return false;
  const status = norm(row?.status);
  return status !== "" && FINISHED.has(status);
}

/** Whether the automatic rule drops this watch now (#535 rules 2 and 3). */
function shouldRemove(w: WatchedFlight, row: ScheduledFlight | null, today: string, nowMs: number): boolean {
  if (!(w.date < today)) return false; // today or later is never auto-removed
  if (row === null) return false; // never resolved: a failed lookup must never drop a watch
  const status = norm(row.status);
  if (status === "") return daysPast(w.date, today) > STALE_NO_STATUS_DAYS; // rule 3
  if (!FINISHED.has(status)) return false; // rule 2 covers only the over statuses
  const best = bestKnownTime(row);
  if (!best) return false; // no time to count 24 h from: leave it showing "finished"
  const at = Date.parse(best);
  if (Number.isNaN(at)) return false;
  return nowMs - at >= REMOVE_AFTER_MS;
}

/** Split the watch list into what stays and what the age rules drop (called after each poll). */
export function pruneWatched(
  list: WatchedFlight[],
  status: Record<string, ScheduledFlight | null>,
  nowMs: number = Date.now(),
): { kept: WatchedFlight[]; removed: WatchedFlight[] } {
  const today = localDate(nowMs);
  const kept: WatchedFlight[] = [];
  const removed: WatchedFlight[] = [];
  for (const w of list) {
    (shouldRemove(w, status[watchKey(w)] ?? null, today, nowMs) ? removed : kept).push(w);
  }
  return { kept, removed };
}
