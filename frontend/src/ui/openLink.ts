import { fetchAircraftDossier, fetchAirportInfo } from "../api/flightApi";
import { onReachabilityChange } from "../api/reachability";
import { sharedAtMs, type FlightLink, type Link } from "../selection/link";
import { findLinkedFlight, findOwnFlight } from "../selection/linkedFlight";
import type { AppStore } from "../state/appState";
import type { AirportSelection, LiveMarker } from "../types/flight";

async function findAirport(code: string): Promise<AirportSelection | null> {
  const info = await fetchAirportInfo(code);
  if (!info || info.latitude === null || info.longitude === null) return null;
  return { code: info.iataCode ?? code, name: info.name ?? code, lat: info.latitude, lon: info.longitude };
}

const nameOf = (link: Link): string => (link.kind === "airport" ? link.code : (link.flight ?? link.plane!.toUpperCase()));

/** "29 Dec", as the reader's own clock has it: the day they'd call it. */
const dayText = (ms: number): string => new Date(ms).toLocaleDateString("en-GB", { day: "numeric", month: "short" });

const overText = (link: FlightLink): string => `This link was for ${link.flight} on ${dayText(sharedAtMs(link)!)}. It isn't flying any more.`;

/** Says who flies the linked flight now, by registration once that is known. */
async function sayFlownBy(store: AppStore, flight: string, icao24: string): Promise<void> {
  const dossier = await fetchAircraftDossier(icao24).catch(() => null);
  if (store.get("selectedId") !== icao24) return;
  store.set("linkNotice", { text: `${flight} is now flown by ${dossier?.registration ?? icao24.toUpperCase()}.` });
}

async function findFlight(store: AppStore, link: FlightLink): Promise<(() => void) | null> {
  const own = store.get("pendingLinkIsOwn") && link.plane !== null;
  const found = await (own ? findOwnFlight(link) : findLinkedFlight(link, Date.now()));
  if (!found) return null;
  const select = (plane: LiveMarker) => (): void => store.get("selectAircraft")(plane);
  if (found.kind === "over") {
    const { today } = found;
    return () => {
      store.set("pendingLink", null);
      store.set("linkNotice", { text: overText(link), action: today ? { label: `Show today's ${link.flight}`, run: select(today) } : undefined });
    };
  }
  return () => {
    select(found.plane)();
    // After the selection, which dismisses any notice before it.
    if (found.landed) store.set("linkNotice", { text: overText(link) });
    if (found.otherPlane) void sayFlownBy(store, link.flight!, found.plane.icao24);
  };
}

/** Looks up what the link means; the answer opens it or says what became of it, or is null when there is no such flight or airport now. */
async function findTarget(store: AppStore, link: Link): Promise<(() => void) | null> {
  if (link.kind === "flight") return findFlight(store, link);
  const airport = await findAirport(link.code);
  return airport && (() => store.get("goToAirport")(airport));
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
