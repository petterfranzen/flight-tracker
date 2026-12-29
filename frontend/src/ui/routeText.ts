import type { KnownRoute } from "../types/flight";

/** "ARN → LHR" (IATA codes, else ICAO); null when neither end is known. */
export function routeCodes(r: KnownRoute): string | null {
  return ends(r.originAirportIata || r.originAirport, r.destinationAirportIata || r.destinationAirport);
}

/** "Stockholm Arlanda → London Heathrow", a code where a name is missing; null when neither name is known. */
export function routeNames(r: KnownRoute): string | null {
  if (!r.originAirportName && !r.destinationAirportName) return null;
  return ends(shortName(r.originAirportName) || r.originAirport, shortName(r.destinationAirportName) || r.destinationAirport);
}

/** The name without a closing "Airport": every name here is one, and the rows are narrow. */
function shortName(name: string | null): string | null {
  return name && name.replace(/\s+Airport$/, "");
}

function ends(from: string | null, to: string | null): string | null {
  return from || to ? `${from || "?"} → ${to || "?"}` : null;
}
