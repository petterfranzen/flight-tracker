import { distanceM } from "./gatePlacement";

/** A view with no airport this near its centre is open sea (or as good as): not worth remembering. */
export const AIRPORT_NEAR_M = 400_000;

// The map's own airport list (worldMapData.ts), a chunk of its own. Nothing on
// the way to the opening view waits for it: until it is here, every place counts
// as having an airport.
let airports: { pos: [number, number] }[] | null = null;
let loading: Promise<void> | null = null;

/** Starts (once) loading the airport list; resolves when it is in, or could not be fetched. */
export function loadAirports(): Promise<void> {
  loading ??= import("../worldMapData").then(
    (m) => {
      airports = m.AIRPORTS;
    },
    () => {},
  );
  return loading;
}

/** False only when the list is loaded and has no airport within AIRPORT_NEAR_M of the place. */
export function hasAirportNear(lat: number, lon: number): boolean {
  return airports === null || airports.some(({ pos }) => distanceM({ lat, lon }, { lat: pos[1], lon: pos[0] }) <= AIRPORT_NEAR_M);
}
