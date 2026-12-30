/**
 * A link to what is open: `/?flight=SAS123&plane=4aad15&at=2026-12-29T23`, or `/?airport=ARN`.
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
 * at once. At least one is set. `at`: the UTC hour the link was made in, as the
 * same callsign flies again another day (./sharedFlight.ts); null without a
 * callsign, or when a link doesn't say.
 */
export interface FlightLink {
  kind: "flight";
  flight: string | null;
  plane: string | null;
  at: string | null;
}

export interface AirportLink {
  kind: "airport";
  code: string;
}

const PARAMS = ["flight", "plane", "at", "airport"] as const;
const CALLSIGN = /^[A-Z0-9]{1,8}$/;
const ICAO24 = /^[0-9a-f]{6}$/;
const AIRPORT_CODE = /^[A-Z0-9-]{2,8}$/;

const matching = (value: string | null | undefined, pattern: RegExp): string | null => (value && pattern.test(value) ? value : null);

/** The UTC hour of an instant, as 2026-12-29T23. */
const utcHour = (ms: number): string => new Date(ms).toISOString().slice(0, 13);

/** The start of the hour a link was made in; null when it doesn't say. */
export const sharedAtMs = ({ at }: FlightLink): number | null => (at ? Date.parse(`${at}:00:00Z`) : null);

/** An hour as a link says it, or null: nonsense, or no such time (31 February). */
function readHour(value: string | null): number | null {
  const ms = Date.parse(`${value}:00:00Z`);
  return !Number.isNaN(ms) && utcHour(ms) === value ? ms : null;
}

/** `sharedAt`: when the link is made. */
export function flightLink(callsign: string | null | undefined, icao24: string | null | undefined, sharedAt: number | null): FlightLink | null {
  const flight = matching(callsign?.trim().toUpperCase(), CALLSIGN);
  const plane = matching(icao24?.trim().toLowerCase(), ICAO24);
  const at = flight && sharedAt !== null ? utcHour(sharedAt) : null;
  return flight || plane ? { kind: "flight", flight, plane, at } : null;
}

export function airportLink(airport: string | null | undefined): AirportLink | null {
  const code = matching(airport?.trim().toUpperCase(), AIRPORT_CODE);
  return code ? { kind: "airport", code } : null;
}

/** The link in an address's query, or null when there is none that makes sense. */
export function readLink(search: string): Link | null {
  const params = new URLSearchParams(search);
  return airportLink(params.get("airport")) ?? flightLink(params.get("flight"), params.get("plane"), readHour(params.get("at")));
}

function linkParams(link: Link | null): Record<(typeof PARAMS)[number], string | null> {
  return {
    flight: link?.kind === "flight" ? link.flight : null,
    plane: link?.kind === "flight" ? link.plane : null,
    at: link?.kind === "flight" ? link.at : null,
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
