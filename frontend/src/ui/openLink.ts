import { fetchAirportInfo, fetchFlightLive, searchFlights } from "../api/flightApi";
import { onReachabilityChange } from "../api/reachability";
import type { FlightLink, Link } from "../selection/link";
import type { AppStore } from "../state/appState";
import type { AirportSelection, LiveMarker } from "../types/flight";

const callsignOf = (p: LiveMarker): string => p.callsign?.trim().toUpperCase() ?? "";

/**
 * The plane a link means: the one it names while it still flies that flight,
 * else whichever flies it now (an aircraft change, or another day's flight).
 */
async function findFlight({ flight, plane }: FlightLink): Promise<LiveMarker | null> {
  const named = plane ? await fetchFlightLive(plane) : null;
  if (named && (!flight || callsignOf(named) === flight)) return named;
  if (!flight) return null;
  const flying = (await searchFlights(flight)).filter((p) => callsignOf(p) === flight);
  return flying.reduce<LiveMarker | null>((latest, p) => (latest && Date.parse(latest.observedAt) >= Date.parse(p.observedAt) ? latest : p), null);
}

async function findAirport(code: string): Promise<AirportSelection | null> {
  const info = await fetchAirportInfo(code);
  if (!info || info.latitude === null || info.longitude === null) return null;
  return { code: info.iataCode ?? code, name: info.name ?? code, lat: info.latitude, lon: info.longitude };
}

const nameOf = (link: Link): string => (link.kind === "airport" ? link.code : (link.flight ?? link.plane!.toUpperCase()));

/** Looks up what the link means; the answer opens it, or is null when there is no such flight or airport now. */
async function findTarget(store: AppStore, link: Link): Promise<(() => void) | null> {
  if (link.kind === "airport") {
    const airport = await findAirport(link.code);
    return airport && (() => store.get("goToAirport")(airport));
  }
  const plane = await findFlight(link);
  return plane && (() => store.get("selectAircraft")(plane));
}

/**
 * Opens what the page's address links to (store `pendingLink`), once
 * `mapReady`: before that the opening view can still move the map. Anything
 * the user opens first wins. With no answer from the server the link stays in
 * the address, and is tried again when the server is back or on a reload.
 */
export function mount(store: AppStore, mapReady: Promise<void>): void {
  if (!store.get("pendingLink")) return;
  let asking = false;

  const unsubscribe = store.subscribeMany(["selectedId", "airportDossier"], () => {
    if (store.get("selectedId") === null && store.get("airportDossier") === null) return;
    unsubscribe();
    store.set("pendingLink", null);
  });

  async function open(): Promise<void> {
    const link = store.get("pendingLink");
    if (!link || asking) return;
    asking = true;
    const target = await findTarget(store, link).catch(() => undefined);
    await mapReady;
    asking = false;
    if (!store.get("pendingLink")) return; // something else was opened meanwhile
    if (target) {
      store.set("linkNotice", null);
      target();
      return;
    }
    if (target === undefined) {
      store.set("linkNotice", { text: `${nameOf(link)} can't be looked up right now.` });
      return;
    }
    store.set("pendingLink", null);
    store.set("linkNotice", {
      text: link.kind === "airport" ? `No airport found for ${link.code}.` : `${nameOf(link)} isn't being tracked now. It may have landed, or not have taken off yet.`,
    });
  }

  onReachabilityChange((state) => {
    if (state === "online") void open();
  });
  void open();
}
