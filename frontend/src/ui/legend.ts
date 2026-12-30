import type { AppStore } from "../state/appState";
import { saveUnits, UNIT_CHOICES } from "../units";
import { h } from "./h";
import { activateModal, isPhone, type ModalHandle } from "./a11y";
import { closeControlPanel, registerControlPanel, toggleControlPanel } from "./controlStack";
import "../components/Legend.css";
import "../components/ControlPanel.css";

function infoIcon(): SVGElement {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("aria-hidden", "true");
  svg.setAttribute("class", "map-legend-toggle-icon");
  svg.innerHTML = '<circle cx="12" cy="12" r="9" /><line x1="12" y1="11" x2="12" y2="16.5" /><circle cx="12" cy="7.5" r="0.6" fill="currentColor" />';
  return svg;
}

/** Which units the aircraft details use: applied at once, kept on this device (units.ts). */
function unitsChoice(store: AppStore): HTMLElement {
  return h(
    "fieldset",
    { className: "map-legend-units-choice" },
    h("legend", null, "Units"),
    ...UNIT_CHOICES.map(({ units, label }) => {
      const input = h("input", {
        type: "radio",
        name: "units",
        value: units,
        onChange: () => {
          store.set("units", units);
          saveUnits(units);
        },
      });
      input.checked = store.get("units") === units;
      return h("label", null, input, label);
    }),
  );
}

/**
 * Static swatch key for the marks on the map that aren't self-evident.
 * Collapsible (mobile FAB pattern like FlightSearch/FavoritesPanel) —
 * purely informational, so defaulting closed costs nothing a first-time
 * user can't get back with one tap. Its `open` state is local and
 * ephemeral (nothing else reads it). The units choice lives here too: the
 * dossier reads it from the store.
 */
export function mount(root: HTMLElement, store: AppStore): () => void {
  let open = false;
  // The phone panel is modal (a11y.ts): Tab stays inside it, Escape closes it,
  // focus returns to the FAB. Desktop renders the list inline, not modal.
  let trap: ModalHandle | null = null;

  const body = h("div", { id: "map-legend-body", className: "map-legend-body control-panel" });
  const closeButton = h("button", { type: "button", className: "map-legend-body-close control-panel-close", onClick: () => closeControlPanel("info") }, "Close legend ✕");
  const toggle = h(
    "button",
    { type: "button", className: "map-legend-toggle", "aria-controls": "map-legend-content", onClick: () => toggleControlPanel("info") },
    infoIcon(),
    " ",
    h("span", null, "Legend ▼"),
  );
  const fab = h(
    "button",
    { type: "button", className: "map-legend-fab control-stack-button", "aria-controls": "map-legend-body", "aria-label": "Legend", onClick: () => toggleControlPanel("info") },
    infoIcon(),
  );
  const list = h(
    "ul",
    { className: "map-legend-list", id: "map-legend-content" },
    h("li", { className: "map-legend-row" }, h("span", { className: "map-legend-swatch map-legend-swatch--aircraft" }), "Live aircraft"),
    h("li", { className: "map-legend-row" }, h("span", { className: "map-legend-swatch map-legend-swatch--watched" }), "Watched"),
    h("li", { className: "map-legend-row" }, h("span", { className: "map-legend-swatch map-legend-swatch--selected" }), "Tracked / selected"),
    h("li", { className: "map-legend-row" }, h("span", { className: "map-legend-swatch map-legend-swatch--airport" }), "Airport"),
    h("li", { className: "map-legend-units" }, unitsChoice(store)),
    h("li", { className: "map-legend-row" }, h("a", { className: "map-legend-privacy", href: "/privacy" }, "Privacy")),
    // The aircraft file's licence asks for this notice; the strip on the map has room for a short form only.
    h(
      "li",
      { className: "map-legend-credit" },
      "Contains information from ",
      h("a", { href: "https://github.com/Mictronics/aircraft-database" }, "Mictronics Aircraft Database"),
      " which is made available under the ",
      h("a", { href: "https://opendatacommons.org/licenses/by/1-0/" }, "ODC Attribution License"),
    ),
  );

  function setOpen(next: boolean): void {
    open = next;
    render();
  }

  /** See flightSearch.ts's syncModal — same modal-on-phone treatment. */
  function syncModal(): void {
    const modal = open && isPhone();
    if (modal && !trap) {
      body.setAttribute("role", "dialog");
      body.setAttribute("aria-modal", "true");
      body.setAttribute("aria-label", "Map legend");
      trap = activateModal(body, { onEscape: () => closeControlPanel("info"), returnTo: fab });
    } else if (!modal && trap) {
      trap.release();
      trap = null;
      body.removeAttribute("role");
      body.removeAttribute("aria-modal");
      body.removeAttribute("aria-label");
    }
  }

  function render(): void {
    body.classList.toggle("control-panel--open", open);
    body.classList.toggle("map-legend-body--open", open);
    toggle.setAttribute("aria-expanded", String(open));
    fab.setAttribute("aria-expanded", String(open));
    fab.setAttribute("aria-label", open ? "Close legend" : "Legend");
    toggle.textContent = "";
    toggle.append(infoIcon(), " ", open ? "Hide legend ▲" : "Legend ▼");
    // Matches the original's `{open && <ul>...}` — absent from the DOM
    // when closed, not just visually hidden.
    if (open) body.appendChild(list);
    else if (list.parentElement) list.remove();
    syncModal();
  }
  render();

  body.append(closeButton, toggle);
  const container = h("div", { className: "map-legend" }, fab, body);
  root.appendChild(container);

  const unregister = registerControlPanel("info", {
    panel: body,
    button: fab,
    open: () => setOpen(true),
    close: () => setOpen(false),
  });

  return () => {
    unregister();
    trap?.release();
    trap = null;
    container.remove();
  };
}
