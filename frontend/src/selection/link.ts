/**
 * A link to what is open: `/?flight=SAS123&plane=4aad15&day=2026-12-29`, or `/?airport=ARN`.
 * The address bar follows the open panel (ui/panelHistory.ts), opening such an
 * address shows the same (ui/openLink.ts), and the panel's Share button hands
 * it on (ui/share.ts). It names the flight or the airport and nothing else.
 *
 * A query and not a path, because the service worker keeps "/" for opening
 * without a network, whatever the query (public/sw.js).
 */
export type Link = FlightLink | AirportLink;

/**
 * `flight`: the callsign, when it is known. `plane`: its ICAO24, which finds it
 * at once. At least one is set. `day`: the UTC day the flight was last heard on
 * when the link was made, as the same callsign flies again another day; null on
 * links from before it was added, and without a callsign.
 */
export interface FlightLink {
  kind: "flight";
  flight: string | null;
  plane: string | null;
  day: string | null;
}

export interface AirportLink {
  kind: "airport";
  code: string;
}

const PARAMS = ["flight", "plane", "day", "airport"] as const;
const CALLSIGN = /^[A-Z0-9]{1,8}$/;
const ICAO24 = /^[0-9a-f]{6}$/;
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const AIRPORT_CODE = /^[A-Z0-9-]{2,8}$/;

const matching = (value: string | null | undefined, pattern: RegExp): string | null => (value && pattern.test(value) ? value : null);

/** The UTC day of an instant, as 2026-12-29; null when it isn't one. */
export function utcDay(instant: string | number): string | null {
  const ms = new Date(instant).getTime();
  return Number.isNaN(ms) ? null : new Date(ms).toISOString().slice(0, 10);
}

/** `at`: when the flight was last heard, or just its day. */
export function flightLink(callsign: string | null | undefined, icao24: string | null | undefined, at: string | null | undefined): FlightLink | null {
  const flight = matching(callsign?.trim().toUpperCase(), CALLSIGN);
  const plane = matching(icao24?.trim().toLowerCase(), ICAO24);
  const day = flight && at ? utcDay(at) : null;
  return flight || plane ? { kind: "flight", flight, plane, day } : null;
}

export function airportLink(airport: string | null | undefined): AirportLink | null {
  const code = matching(airport?.trim().toUpperCase(), AIRPORT_CODE);
  return code ? { kind: "airport", code } : null;
}

/** The link in an address's query, or null when there is none that makes sense. */
export function readLink(search: string): Link | null {
  const params = new URLSearchParams(search);
  return airportLink(params.get("airport")) ?? flightLink(params.get("flight"), params.get("plane"), matching(params.get("day"), DAY));
}

function linkParams(link: Link | null): Record<(typeof PARAMS)[number], string | null> {
  return {
    flight: link?.kind === "flight" ? link.flight : null,
    plane: link?.kind === "flight" ? link.plane : null,
    day: link?.kind === "flight" ? link.day : null,
    airport: link?.kind === "airport" ? link.code : null,
  };
}

/** `address` with its link replaced (null: taken out); null when it already says so. Any other parameter stays. */
export function withLink(address: URL, link: Link | null): string | null {
  const wanted = linkParams(link);
  const params = new URLSearchParams(address.search);
  if (PARAMS.every((name) => params.get(name) === wanted[name])) return null;
  for (const name of PARAMS) {
    if (wanted[name]) params.set(name, wanted[name]);
    else params.delete(name);
  }
  const query = params.toString();
  return `${address.pathname}${query ? `?${query}` : ""}${address.hash}`;
}

/** The address to hand on: made from the link alone, so nothing else in the address bar comes along. */
export function shareUrl(link: Link): string {
  return new URL(withLink(new URL("/", location.origin), link) ?? "/", location.origin).href;
}
