import type { AppStore } from "../state/appState";
import { fetchAircraftDossier } from "../api/flightApi";
import type { GateTracker } from "./gate";
import type { Trail } from "./trail";
import type { SelectionPolls } from "./polls";

/**
 * The per-selection lifecycle (history/dossier fetch; the polls are in
 * ./polls.ts), split out of boot() with its comments. Returns the effect boot()
 * runs on every selectedId change; it owns the selection sequence counter that
 * drops a superseded selection's answers.
 */
export interface SelectionLifecycleDeps {
  store: AppStore;
  polls: SelectionPolls;
  gate: GateTracker;
  trail: Trail;
}

// How long a selection waits for the dossier's leg start before drawing the
// fallback window instead. The dossier normally answers well inside this.
const LEG_START_WAIT_MS = 1_500;

export function createSelectionLifecycle({ store, polls, gate, trail }: SelectionLifecycleDeps): () => void {
  let selectionEffectSeq = 0;

  return function onSelectedIdChanged(): void {
    const seq = ++selectionEffectSeq;
    polls.stop();

    // Cleared unconditionally: switching directly from aircraft A to B
    // never passes through "selected = null".
    gate.reset();
    trail.reset();

    const selectedId = store.get("selectedId");
    if (!selectedId) {
      store.set("dossier", null);
      store.set("selectedPos", null);
      return;
    }

    polls.start(selectedId);

    store.set("dossier", null); // clear the previous aircraft's fields while the new lookup is in flight
    // A dossier that fails simply means no leg start: the fallback below draws
    // the last continuous run instead. The selection (the marker, the panel)
    // is never held up by it.
    const dossier = fetchAircraftDossier(selectedId).catch(() => null);

    // The dossier's leg start is where this selection's trail begins. Wait for
    // it before asking for any history at all: a history that lands first
    // carries every earlier leg of the same airframe (an out-and-back, a
    // turnaround), and drawing that is the long, complex trail that then snaps
    // short. Also the guard the history fetch used to need has moved here: a
    // superseded selection never reaches the fetch.
    const legStart = Promise.race([
      dossier.then((d) => d?.legStartAt ?? null),
      new Promise<null>((resolve) => setTimeout(() => resolve(null), LEG_START_WAIT_MS)),
    ]);

    dossier.then((d) => {
      if (seq !== selectionEffectSeq) return; // superseded by a newer selection
      store.set("dossier", d);
      trail.onLegStart(d?.legStartAt ?? null);
    });

    legStart.then((start) => {
      if (seq !== selectionEffectSeq) return; // superseded by a newer selection
      trail.loadLeg(selectedId, start, () => seq === selectionEffectSeq);
    });
  };
}
