import { fetchAircraftDossier, fetchFlightLive, fetchFlightStatus, fetchHistory, searchFlights } from "../api/flightApi";
import type { LiveMarker } from "../types/flight";
import { utcDay, type FlightLink } from "./link";

const MINUTE_MS = 60_000;
/** A named plane heard this lately is flying the flight; no need to look for another. */
const JUST_HEARD_MS = 15 * MINUTE_MS;
/** Heard within this: in the air now, or landed so lately that its panel is still about this flight. */
const RECENT_MS = 120 * MINUTE_MS;
/** In the air when last heard, and not for longer than this: probably out of coverage, over an ocean. */
const MAX_SILENCE_MS = 12 * 60 * MINUTE_MS;

/**
 * What a flight's link means now. `open`: the flight itself; `landed` when it
 * has flown and is down, `otherPlane` when it isn't the plane the link names.
 * `over`: another day's flight, with the one that has the callsign in the air
 * now, if any. A flight still in the air past midnight is the same flight.
 */
export type LinkedFlight = { kind: "open"; plane: LiveMarker; landed: boolean; otherPlane: boolean } | { kind: "over"; today: LiveMarker | null };

const callsignOf = (p: LiveMarker): string => p.callsign?.trim().toUpperCase() ?? "";
const heardAt = (p: LiveMarker): number => Date.parse(p.observedAt);

/** On the ground by its own report, or by the server's word for a plane that went silent (coverage-gap state). */
async function isDown(p: LiveMarker): Promise<boolean> {
  if (p.onGround) return true;
  const state = (await fetchFlightStatus(p.icao24))?.state;
  return state !== undefined && state !== "LIVE" && state !== "COVERAGE_LOST";
}

/** Whether the plane's current or latest leg had taken off by the end of `day`. An implausibly long one is several. */
async function tookOffBy(p: LiveMarker, day: string): Promise<boolean> {
  const dossier = await fetchAircraftDossier(p.icao24);
  if (!dossier?.legStartAt || dossier.flightMinutes === null) return false;
  return utcDay(dossier.legStartAt)! <= day;
}

/** A plane on the ground carries its callsign before take-off too: whether it has flown it. */
async function hasFlown(p: LiveMarker, flight: string, now: number): Promise<boolean> {
  const start = (await fetchAircraftDossier(p.icao24))?.legStartAt;
  if (!start) return false;
  const leg = await fetchHistory(p.icao24, start, new Date(now).toISOString());
  return leg.some((report) => !report.onGround && callsignOf(report) === flight);
}

/** The plane that flies `flight` now: of several, the one heard last. */
async function findFlying(flight: string, named: LiveMarker | null, now: number): Promise<LiveMarker | null> {
  const isCandidate = (p: LiveMarker): boolean => callsignOf(p) === flight && !p.onGround && now - heardAt(p) <= RECENT_MS;
  if (named && isCandidate(named) && now - heardAt(named) <= JUST_HEARD_MS && !(await isDown(named))) return named;
  const others = (await searchFlights(flight)).filter((p) => p.icao24 !== named?.icao24);
  const candidates = [...(named ? [named] : []), ...others].filter(isCandidate).sort((a, b) => heardAt(b) - heardAt(a));
  for (const p of candidates) {
    if (!(await isDown(p))) return p;
  }
  return null;
}

/** Null: no such plane, or, for a link without a day, nothing to say about the flight. Throws when the server doesn't answer. */
export async function findLinkedFlight(link: FlightLink, now: number): Promise<LinkedFlight | null> {
  const { flight, plane, day } = link;
  const named = plane ? await fetchFlightLive(plane) : null;
  const open = (p: LiveMarker, landed = false): LinkedFlight => ({ kind: "open", plane: p, landed, otherPlane: plane !== null && p.icao24 !== plane });
  if (!flight) return named && open(named);

  // Same day: it is the flight, whoever flies it. Later: only the same plane, up since that day.
  const sameDay = day === null || day >= utcDay(now)!;
  const isLinked = async (p: LiveMarker): Promise<boolean> => sameDay || ((plane === null || p.icao24 === plane) && (await tookOffBy(p, day)));

  const flying = await findFlying(flight, named, now);
  if (flying) return (await isLinked(flying)) ? open(flying) : { kind: "over", today: flying };

  if (named && (await isLinked(named))) {
    if (callsignOf(named) === "") return open(named);
    if (callsignOf(named) === flight) {
      const silence = now - heardAt(named);
      if (!(await isDown(named))) {
        if (silence <= MAX_SILENCE_MS) return open(named);
      } else if (silence <= RECENT_MS) {
        return open(named, await hasFlown(named, flight, now));
      }
    }
  }
  return day === null ? null : { kind: "over", today: null };
}
