import type { AppStore } from "../state/appState";
import { h } from "./h";
import { openSkyLink } from "./openSkyCredit";

/**
 * The Active/Seen chip, with the credit for the positions under the counts.
 * Built once; only the two numbers change, so the link keeps its focus and the
 * live region (the counts, without the credit) is never itself replaced: one
 * that is, is not reliably announced.
 *
 * Inert at construction: nothing renders or subscribes until `mount()`.
 */
export interface TrackedChipDeps {
  root: HTMLElement;
  store: AppStore;
}

export interface TrackedChip {
  /** Render the chip and keep its counts current. */
  mount: () => void;
}

export function createTrackedChip({ root, store }: TrackedChipDeps): TrackedChip {
  function mount(): void {
    const active = h("span", { className: "tracked-chip-value" });
    const seen = h("span", { className: "tracked-chip-value tracked-chip-value--seen" });
    root.appendChild(
      h(
        "div",
        { className: "tracked-chip" },
        h(
          "div",
          // The click handler does nothing: it makes this a tap target of its own. Without
          // one, a touch browser moves a tap on the counts to the link below them.
          { className: "tracked-chip-counts", onClick: () => {} },
          h("span", { className: "tracked-chip-dot", "aria-hidden": "true" }),
          h(
            "div",
            { className: "tracked-chip-rows", "aria-live": "polite", "aria-atomic": "true" },
            h("div", { className: "tracked-chip-row tracked-chip-row--active" }, h("span", { className: "tracked-chip-label" }, "Active"), active),
            h("div", { className: "tracked-chip-row tracked-chip-row--seen" }, h("span", { className: "tracked-chip-label" }, "Seen"), seen),
          ),
        ),
        openSkyLink("tracked-chip-credit", "Data: OpenSky"),
      ),
    );
    const show = (): void => {
      active.textContent = store.get("trackedCount").toLocaleString();
      seen.textContent = store.get("seenCount").toLocaleString();
    };
    show();
    store.subscribeMany(["trackedCount", "seenCount"], show);
  }

  return { mount };
}
