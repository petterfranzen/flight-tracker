import type { AppStore } from "../state/appState";
import { DEPTH, entryDepth, isOwnEntry, OWN } from "../state/historyEntry";
import { airportLink, flightLink, withLink, type Link } from "../selection/link";
import { closeTopModal, modalCount, onModalsChange } from "./a11y";

/**
 * The browser's (or phone's) Back closes what lies on top instead of leaving
 * the app: first a modal (a phone drawer, the resume dialog), then the open
 * aircraft or airport panel. There is one extra history entry per open layer,
 * however many selections replace each other in the panel; Back pops one, and
 * closing a layer any other way pops it too, so no dead step is left behind.
 *
 * `sync` makes the two agree, whichever changed. It also clears an entry with
 * no layer: a reload with a panel open, or Forward after Back closed one.
 *
 * It also keeps the address naming what is open (selection/link.ts). A link
 * the page was opened with stays there until it is open or given up.
 */
export function mount(store: AppStore): void {
  // history.go() lands later, as a popstate; until then history.state is still the old entry's.
  let goingBack = false;
  let queued = false;

  const panelOpen = (): boolean => store.get("selectedId") !== null || store.get("airportDossier") !== null;
  const layers = (): number => modalCount() + (panelOpen() ? 1 : 0);

  function openLink(): Link | null {
    const airport = store.get("airportDossier");
    if (airport) return airportLink(airport.code);
    const id = store.get("selectedId");
    if (id === null) return store.get("pendingLink");
    const pos = store.get("selectedPos");
    return pos?.icao24 === id ? flightLink(pos.callsign, id, Date.now()) : flightLink(null, id, null);
  }

  /** Only when it changed: browsers limit how often a page may do this. */
  function syncAddress(): void {
    const address = withLink(new URL(location.href), openLink());
    if (address !== null) history.replaceState(history.state, "", address);
  }

  /** Not while a link someone sent is still being looked up, under a drawer: a reload must look it up again. */
  function markOwn(): void {
    if (isOwnEntry() || (store.get("pendingLink") !== null && !store.get("pendingLinkIsOwn"))) return;
    history.replaceState({ ...history.state, [OWN]: true }, "");
  }

  /** Modals lie over the panel, so the panel is on top only once they are gone. */
  function closeTopLayer(): void {
    if (modalCount() > 0) {
      closeTopModal();
      return;
    }
    if (store.get("selectedId") !== null) store.get("closeAircraftPanel")();
    if (store.get("airportDossier") !== null) store.get("closeAirportPanel")();
  }

  function closeDownTo(depth: number): void {
    for (let open = layers(); open > depth; open = layers()) {
      closeTopLayer();
      if (layers() >= open) return; // a layer that won't close: sync puts its entry back
    }
  }

  function sync(): void {
    queued = false;
    if (goingBack) return;
    const open = layers();
    if (open > 0) markOwn(); // before the entries above it, which copy it
    for (let depth = entryDepth() + 1; depth <= open; depth++) {
      history.pushState({ ...history.state, [DEPTH]: depth }, "");
    }
    if (entryDepth() > open) {
      goingBack = true;
      history.go(open - entryDepth());
      return; // the address belongs to the entry it lands on
    }
    syncAddress();
  }

  // One change can close a layer and open another (a drawer for another
  // drawer, a search hit for its panel, an airport for an aircraft): look only
  // once it is done.
  function queueSync(): void {
    if (queued) return;
    queued = true;
    queueMicrotask(sync);
  }
  // selectedPos: the callsign can arrive, or change, after the selection.
  store.subscribeMany(["selectedId", "airportDossier", "selectedPos", "pendingLink"], queueSync);
  onModalsChange(queueSync);

  window.addEventListener("popstate", () => {
    const ownBack = goingBack;
    goingBack = false;
    if (!ownBack) closeDownTo(entryDepth());
    sync();
  });

  sync();
}
