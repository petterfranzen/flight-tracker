import type { AppStore } from "../state/appState";
import type { AirportSelection, LiveMarker } from "../types/flight";
import type { TrafficState } from "../map/traffic";
import { fetchAirportInfo } from "../api/flightApi";

/**
 * The selection actions boot() wires into the store (select an aircraft or an
 * airport, close either panel, expand the sheet, refocus the plane), split out
 * of boot() with their comments.
 *
 * Inert at construction: nothing reads the store or starts a timer until an
 * action is called.
 */
export interface SelectionActions {
  handleSelectAircraft: (selected: LiveMarker) => void;
  handleSelectAirport: (ap: AirportSelection) => void;
  closeAircraftPanel: () => void;
  closeAirportPanel: () => void;
  toggleDossierExpanded: () => void;
  requestFocusPlane: () => void;
}

// How long a new selection waits for a fresh server position before the
// map flies to the (possibly stale) one it was selected with anyway.
const FRESH_POSITION_WAIT_MS = 1_500;

export function createSelectionActions(store: AppStore, traffic: TrafficState): SelectionActions {
  let freshWaitTimer: ReturnType<typeof setTimeout> | null = null;

  function handleSelectAircraft(selected: LiveMarker): void {
    // Lists (favourites, search results) hand over the position they last
    // fetched, which can be many seconds old; the map flies only once a
    // fresh one arrives (the priority poll starts on selection, or a live
    // push lands first) — or after FRESH_POSITION_WAIT_MS regardless.
    const known = traffic.positions.get(selected.icao24);
    const p: LiveMarker = known ?? selected;
    if (p.icao24 !== store.get("selectedId")) {
      store.set("selectedPosFresh", false);
      if (freshWaitTimer) clearTimeout(freshWaitTimer);
      freshWaitTimer = setTimeout(() => {
        if (store.get("selectedId") === p.icao24) store.set("selectedPosFresh", true);
      }, FRESH_POSITION_WAIT_MS);
    }
    store.set("airportDossier", null);
    store.set("selectedId", p.icao24); // no-op (and no effect re-run) if already selected — matches the original's state bail-out
    const prevSelectedPos = store.get("selectedPos");
    store.set("selectedPos", prevSelectedPos && prevSelectedPos.icao24 === p.icao24 ? { ...prevSelectedPos, ...p } : { ...p, altitudeM: null, velocityMs: null, verticalRateMs: null });
    store.set("dossierExpanded", false);
  }
  function handleSelectAirport(ap: AirportSelection): void {
    store.set("selectedId", null);
    store.set("airportInfo", null);
    store.set("airportDossier", ap);
    store.set("dossierExpanded", false);
    fetchAirportInfo(ap.code)
      .then((info) => {
        // Another airport may have been chosen while this answer was on its way.
        if (store.get("airportDossier")?.code === ap.code) store.set("airportInfo", info);
      })
      .catch(() => {});
  }
  function closeAircraftPanel(): void {
    store.set("selectedId", null);
  }
  function closeAirportPanel(): void {
    store.set("airportDossier", null);
  }
  function toggleDossierExpanded(): void {
    store.update("dossierExpanded", (v) => !v);
  }
  function requestFocusPlane(): void {
    store.update("focusRequest", (n) => n + 1);
  }

  return { handleSelectAircraft, handleSelectAirport, closeAircraftPanel, closeAirportPanel, toggleDossierExpanded, requestFocusPlane };
}
