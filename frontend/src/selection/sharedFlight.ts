import type { FlightPosition } from "../types/flight";

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;

/** In the air when last heard, and silent for no longer than this: probably out of coverage, over an ocean. */
export const MAX_SILENCE_MS = 12 * HOUR_MS;
/** Not in the air when it was shared: the flight is the one that takes off within this. */
const MAX_WAIT_MS = 12 * HOUR_MS;
/** As the server splits legs (FlightPositionRepository.findCurrentLegTakeoffTime): this silent, from this low, it had landed. */
const LANDED_SILENCE_MS = 20 * MINUTE_MS;
const LANDED_BELOW_M = 3000;

/** The parts of a report that tell one flight from the next. */
export type Report = Pick<FlightPosition, "callsign" | "observedAt" | "altitudeM" | "onGround">;

/** What is known of one plane around the time of sharing and since, oldest report first. */
export interface PlaneReports {
  icao24: string;
  reports: Report[];
}

/** One flight by one plane. */
export interface Leg {
  icao24: string;
  /** Null: never sent. */
  callsign: string | null;
  /** First and last heard in the air. */
  tookOff: number;
  lastUp: number;
  /** Until when it may have been in the air: later than `lastUp` when it went silent. */
  upUntil: number;
  /** The plane hasn't flown since. */
  latest: boolean;
}

export const callsignOf = (report: Pick<Report, "callsign">): string | null => report.callsign?.trim().toUpperCase() || null;

function legsOf({ icao24, reports }: PlaneReports): Leg[] {
  const legs: Leg[] = [];
  let leg: Leg | null = null; // the one still in the air
  let low = false;
  for (const report of reports) {
    const at = Date.parse(report.observedAt);
    const callsign = callsignOf(report);
    if (leg) {
      const silence = at - leg.lastUp;
      const landed = silence > MAX_SILENCE_MS || (low && silence >= LANDED_SILENCE_MS);
      const renamed = callsign !== null && leg.callsign !== null && callsign !== leg.callsign;
      if (report.onGround || landed || renamed) {
        leg.upUntil = Math.min(leg.upUntil, at);
        leg = null;
      }
    }
    if (report.onGround) continue;
    if (!leg) {
      leg = { icao24, callsign, tookOff: at, lastUp: at, upUntil: at, latest: false };
      legs.push(leg);
    }
    low = (report.altitudeM ?? 0) < LANDED_BELOW_M;
    leg.callsign ??= callsign;
    leg.lastUp = at;
    leg.upUntil = at + (low ? LANDED_SILENCE_MS : MAX_SILENCE_MS);
  }
  if (legs.length > 0) legs[legs.length - 1].latest = true;
  return legs;
}

/** The time in a link is a whole hour; it was shared somewhere in it. */
const sharedBefore = (at: number): number => at + HOUR_MS;

/** Whether the shared flight can still take off: nobody has flown it, and it isn't too late. */
export const mayStillTakeOff = (at: number, now: number): boolean => now < sharedBefore(at) + MAX_WAIT_MS;

/**
 * Which flight a link means, shared in the hour from `at`, among the flights
 * of the planes known: the one with its callsign in the air then or, when none
 * was, the first to take off within 12 hours after. Anything later is another
 * flight. `plane` is the one the link names: it goes before another in the air
 * at the same time, and counts without a callsign too. Null: none has flown it.
 */
export function sharedFlight(flight: string, plane: string | null, at: number, planes: PlaneReports[]): Leg | null {
  const legs = planes
    .flatMap(legsOf)
    .filter((leg) => leg.callsign === flight || (leg.callsign === null && leg.icao24 === plane))
    .sort((a, b) => a.tookOff - b.tookOff);
  // The last to take off first: one that landed within the hour gives way to the next.
  const inTheAir = legs.filter((leg) => leg.tookOff < sharedBefore(at) && leg.upUntil >= at).reverse();
  return (
    inTheAir.find((leg) => leg.icao24 === plane) ??
    inTheAir[0] ??
    legs.find((leg) => leg.tookOff >= sharedBefore(at) && leg.tookOff < sharedBefore(at) + MAX_WAIT_MS) ??
    null
  );
}
