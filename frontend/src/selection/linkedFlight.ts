import { fetchFlightLive, fetchFlightStatus, fetchHistory, searchFlights } from "../api/flightApi";
import type { FlightPosition, FlightStatus, LiveFlight, LiveMarker } from "../types/flight";
import { sharedAtMs, type FlightLink } from "./link";
import { callsignOf, MAX_SILENCE_MS, mayStillTakeOff, sharedFlight, type PlaneReports } from "./sharedFlight";

const MINUTE_MS = 60_000;
/** Down for no longer than this, its panel is still about this flight. */
const RECENT_MS = 120 * MINUTE_MS;
/** A link older than this is about a flight that is over; its planes' reports needn't be asked for. */
const MAX_LINK_AGE_MS = 48 * 60 * MINUTE_MS;
/** Planes with the same callsign to look into, the ones heard last. Seldom more than one. */
const MAX_PLANES = 5;

/**
 * What a flight's link means now. `open`: the flight itself; `landed` when it
 * has flown and is down, `otherPlane` when it isn't the plane the link names.
 * `over`: that flight has ended; `today` is the one that has the callsign in
 * the air now, if any.
 */
export type LinkedFlight = { kind: "open"; plane: LiveMarker; landed: boolean; otherPlane: boolean } | { kind: "over"; today: LiveMarker | null };

const heardAt = (p: LiveMarker): number => Date.parse(p.observedAt);

type Plane = FlightPosition & Pick<LiveFlight, "flightStatus">;
type State = FlightStatus["state"];
const FLYING: ReadonlySet<State | undefined> = new Set<State>(["IN_AIR", "QUIET", "SHOULD_BE_LANDING"]);
const DOWN: ReadonlySet<State | undefined> = new Set<State>(["ON_GROUND", "LANDED"]);

/** What the server says the plane's flight is doing. The search's planes carry it already. */
async function withState(p: Plane): Promise<{ plane: Plane; state: State | undefined }> {
  return { plane: p, state: (p.flightStatus ?? (await fetchFlightStatus(p.icao24))?.flightStatus)?.state };
}

/** The plane's reports from just before the link was made: long enough to catch one silent over an ocean at the time. */
async function reportsSince(icao24: string, latest: FlightPosition | undefined, at: number, now: number): Promise<PlaneReports> {
  const stored = await fetchHistory(icao24, new Date(at - MAX_SILENCE_MS).toISOString(), new Date(now).toISOString());
  // The latest may not be stored yet.
  return { icao24, reports: latest ? [...stored.filter((report) => Date.parse(report.observedAt) < heardAt(latest)), latest] : stored };
}

/** Null: no such plane, or nothing to say about the flight. Throws when the server doesn't answer. */
export async function findLinkedFlight(link: FlightLink, now: number): Promise<LinkedFlight | null> {
  const { flight, plane } = link;
  const named = plane ? await fetchFlightLive(plane) : null;
  const open = (p: LiveMarker, landed = false): LinkedFlight => ({ kind: "open", plane: p, landed, otherPlane: plane !== null && p.icao24 !== plane });
  if (!flight) return named && open(named);

  const found = (await searchFlights(flight)).filter((p) => callsignOf(p) === flight);
  const others = found.filter((p) => p.icao24 !== plane);
  const own: Plane[] = named ? [{ ...named, flightStatus: found.find((p) => p.icao24 === plane)?.flightStatus }] : [];
  const planes = [...own, ...others].sort((a, b) => heardAt(b) - heardAt(a)).slice(0, MAX_PLANES);
  const states = await Promise.all(planes.map(withState));
  // Of several, the one heard last.
  const flying = states.find((s) => callsignOf(s.plane) === flight && FLYING.has(s.state))?.plane ?? null;
  const waiting = named && [flight, null].includes(callsignOf(named)) ? named : null;

  const at = sharedAtMs(link);
  if (at === null) {
    if (flying) return open(flying);
    return waiting && callsignOf(waiting) === null ? open(waiting) : null;
  }
  if (now - at > MAX_LINK_AGE_MS) return { kind: "over", today: flying };

  const ids = new Set([...(plane ? [plane] : []), ...planes.map((p) => p.icao24)]);
  const known = await Promise.all([...ids].map((id) => reportsSince(id, planes.find((p) => p.icao24 === id), at, now)));
  const shared = sharedFlight(flight, plane, at, known);
  if (!shared && mayStillTakeOff(at, now)) return waiting && open(waiting);
  const its = shared?.latest ? states.find(({ plane: p }) => p.icao24 === shared.icao24) : undefined;
  if (shared && its && [flight, null].includes(callsignOf(its.plane))) {
    const down = its.plane.onGround || DOWN.has(its.state);
    if (FLYING.has(its.state) || now - shared.lastUp <= (down ? RECENT_MS : MAX_SILENCE_MS)) return open(its.plane, down);
  }
  return { kind: "over", today: flying };
}

/** The plane the page had open before a reload: the same one again, whatever became of its flight. */
export async function findOwnFlight({ plane }: FlightLink): Promise<LinkedFlight | null> {
  const p = plane ? await fetchFlightLive(plane) : null;
  return p && { kind: "open", plane: p, landed: false, otherPlane: false };
}
