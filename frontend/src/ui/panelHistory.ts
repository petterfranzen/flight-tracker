import type { AppStore } from "../state/appState";

/** Marks the history entry that stands for an open panel. */
const MARK = "panelOpen";

function onPanelEntry(): boolean {
  return (history.state as Record<string, unknown> | null)?.[MARK] === true;
}

/**
 * The browser's (or phone's) Back closes the open aircraft or airport panel
 * instead of leaving the app. While a panel is open there is one extra history
 * entry, however many selections replace each other in it; Back pops it, and
 * closing the panel any other way pops it too, so no dead step is left behind.
 *
 * `sync` makes the two agree, whichever changed. It also clears an entry with
 * no panel: a reload with a panel open, or Forward after Back closed one.
 */
export function mount(store: AppStore): void {
  // history.back() lands later, as a popstate; until then history.state is still the old entry's.
  let goingBack = false;
  let queued = false;

  const panelOpen = (): boolean => store.get("selectedId") !== null || store.get("airportDossier") !== null;

  function sync(): void {
    queued = false;
    if (goingBack) return;
    const open = panelOpen();
    if (open === onPanelEntry()) return;
    if (open) {
      history.pushState({ ...history.state, [MARK]: true }, "");
    } else {
      goingBack = true;
      history.back();
    }
  }

  // Going from an airport to an aircraft (or back) clears one slot before it
  // sets the other: look only once both are in.
  store.subscribeMany(["selectedId", "airportDossier"], () => {
    if (queued) return;
    queued = true;
    queueMicrotask(sync);
  });

  window.addEventListener("popstate", () => {
    const ownBack = goingBack;
    goingBack = false;
    if (!ownBack && !onPanelEntry()) {
      if (store.get("selectedId") !== null) store.get("closeAircraftPanel")();
      if (store.get("airportDossier") !== null) store.get("closeAirportPanel")();
    }
    sync();
  });

  sync();
}
