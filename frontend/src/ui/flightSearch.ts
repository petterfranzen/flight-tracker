import type { AppStore } from "../state/appState";
import type { AirportSelection, LiveFlight } from "../types/flight";
import { searchAirport, searchFlights, searchFlightsByAirport, searchSchedule, type ScheduledFlight, type ScheduleQuery } from "../api/flightApi";
import { watchKey, type WatchedFlight } from "../watchlist";
import { isFinished } from "../watchStatus";
import { notificationPermission, requestNotificationPermission } from "../notify/notifier";
import { setFlightEnabled } from "../notify/state";
import { h, clear } from "./h";
import { activateModal, COMPACT_QUERY, isPhone, type ModalHandle } from "./a11y";
import { closeControlPanel, registerControlPanel, toggleControlPanel } from "./controlStack";
import { SearchBox, type SearchResult } from "./searchBox";
import { hitsList, notifyBlock, rescrollWhenSettled, routeOf, searchQuery, watchedRow } from "./flightSearchRows";
import "../components/FlightSearch.css";
import "../components/ControlPanel.css";

function searchIconSvg(): SVGElement {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("aria-hidden", "true");
  svg.setAttribute("focusable", "false");
  svg.innerHTML =
    '<path d="M15.5 14h-.79l-.28-.27a6.5 6.5 0 1 0-.7.7l.27.28v.79l5 4.99L20.49 19l-4.99-5zm-6 0a4.5 4.5 0 1 1 0-9 4.5 4.5 0 0 1 0 9z" fill="currentColor" />';
  return svg;
}

const PANEL_MODAL_ATTRS: Record<string, string> = { role: "dialog", "aria-modal": "true", "aria-label": "Search flights" };

/** The airport the text means, then the live flights to or from it. Either half failing leaves the other. */
async function searchByAirport(query: string): Promise<SearchResult[]> {
  const [airport, flights] = await Promise.all([searchAirport(query).catch(() => null), searchFlightsByAirport(query).catch(() => [])]);
  return airport ? [airport, ...flights] : flights;
}

/** What the airport box's rows open: a flight, or the airport itself. */
interface AirportBoxChoice {
  onChoose: (p: LiveFlight) => void;
  onChooseAirport: (ap: AirportSelection) => void;
}

/** The airport box: an airport and the live planes to or from it, by name, city, IATA or ICAO code. */
function airportSearchBox(status: HTMLElement, attach: (list: HTMLElement) => void, choice: AirportBoxChoice, onEscape: () => void): SearchBox {
  return new SearchBox({
    inputAttrs: {
      type: "text",
      className: "flight-search-input flight-search-airport-input",
      placeholder: "Search by airport…",
      role: "combobox",
      "aria-controls": "flight-search-route-listbox",
      "aria-autocomplete": "list",
      "aria-label": "Airport and its live flights (name, IATA or ICAO code)",
    },
    listboxId: "flight-search-route-listbox",
    optionIdPrefix: "flight-search-route-option",
    search: searchByAirport,
    airportNames: true,
    minLength: 2, // one letter matches most airports; the server's minimum too (AirportController)
    status,
    attach,
    ...choice,
    onEscape,
  });
}

/** The FAB's open state, label and watched-count badge. */
function renderFab(fab: HTMLElement, count: number, open: boolean): void {
  fab.setAttribute("aria-expanded", String(open));
  fab.setAttribute("aria-label", open ? "Close search" : `Search flights${count ? `, ${count} watched` : ""}`);
  let badge = fab.querySelector<HTMLElement>(".flight-search-count");
  if (!count) return badge?.remove();
  badge ??= fab.appendChild(h("span", { className: "flight-search-count", "aria-hidden": "true" }));
  badge.textContent = String(count);
}

/** Calls `handler` on every pointerdown outside `container`; returns the remover. */
function onPointerDownOutside(container: HTMLElement, handler: () => void): () => void {
  const listener = (e: PointerEvent): void => {
    if (!container.contains(e.target as Node)) handler();
  };
  document.addEventListener("pointerdown", listener);
  return () => document.removeEventListener("pointerdown", listener);
}

/** The HTTP status in a fetch error's message ("Search failed (500)" / "flight search failed: 500"), or null. */
function statusOf(reason: unknown): number | null {
  const m = reason instanceof Error ? reason.message.match(/(\d{3})/) : null;
  return m ? Number(m[1]) : null;
}

/** A failed lookup's own message, or a generic fallback when it carries none. */
function reasonMessage(reason: unknown): string {
  return reason instanceof Error ? reason.message : "Search failed";
}

/** A failed lookup named beside the results it did not stop: "Schedule lookup failed (500)". */
function lookupNote(what: string, reason: unknown): string {
  const status = statusOf(reason);
  return status === null ? reasonMessage(reason) : `${what} (${status})`;
}

/**
 * The search's honest status line, "" when it found what it was asked for. A
 * schedule lookup that failed is a note beside the live hits it still has (or
 * the whole result when it has none); a live lookup that failed with no
 * schedule rows is the whole failure, never "No matching flights".
 */
function searchError(
  schedule: PromiseSettledResult<ScheduledFlight[]>,
  live: PromiseSettledResult<LiveFlight[]>,
  rows: ScheduledFlight[],
  hits: LiveFlight[],
): string {
  if (schedule.status === "rejected") {
    return hits.length ? lookupNote("Schedule lookup failed", schedule.reason) : reasonMessage(schedule.reason);
  }
  if (live.status === "rejected" && !rows.length) return lookupNote("Search failed", live.reason);
  return "";
}

/** Whether the text can be a flight number on the schedule boards ("SK528"), as the backend sees it; not "A380-800" or "Emirates". */
const isFlightNumber = (text: string): boolean => /^(?=.*[A-Z])[A-Z0-9]{2,3}\d{1,4}[A-Z]?$/.test(text.replace(/\s+/g, "").toUpperCase());

/** The status line when neither lookup found anything. */
function nothingFound(query: ScheduleQuery): string {
  const note = query.flight ? detailsNote(query.flight) : "";
  return note ? `No matching flights.${note}` : "No matching flights";
}

/** Text that asks for an aircraft type: "A380-800", "747", "AT72", "Dreamliner". */
const TYPE = new RegExp(
  "^\\s*(?:" +
    "A[ -]?(?:[23]\\d\\d|[12]\\dN|3\\d[A-Z])|(?:B[ -]?)?7[0-8]7|B[37]\\d[A-Z\\d]|(?:E|ERJ|EMB)[ -]?(?:1\\d\\d|7[05])|" +
    "AT[47]\\d|DH8|DHC|Q[ -]?[1-4]00|CRJ|CS[13]00|BCS|MD[ -]?\\d\\d|" +
    "(?:airbus|boeing|embraer|bombardier|atr|dash|fokker|saab|cessna|piper|pilatus|gulfstream|learjet|antonov|concorde|" +
    "dreamliner|jumbo|super ?jumbo|triple ?seven|max)\\b)",
  "i",
);
/** A registration: "SE-ROA", "9V-SKU", "N423AS". */
const REGISTRATION = /^\s*(?:[A-Z0-9]{1,2}-[A-Z0-9]{1,5}|N\d{1,5}[A-Z]{0,2})\s*$/i;

/**
 * Said after an empty answer to a type or a registration, so that "no A380" isn't read as none in
 * the air. Airlines and flights are found by the callsign, which every plane sends.
 */
const detailsNote = (text: string): string =>
  TYPE.test(text) || REGISTRATION.test(text) ? " Type and registration are known only for planes looked up here before." : "";

/** Both lookups for one query: the schedule (Swedavia boards) unless the text can't be on one, and live planes for the text. */
async function runSearch(query: ScheduleQuery): Promise<{ rows: ScheduledFlight[]; live: LiveFlight[]; error: string }> {
  const [schedule, live] = await Promise.allSettled([
    query.flight && !isFlightNumber(query.flight) ? Promise.resolve([]) : searchSchedule(query),
    query.flight ? searchFlights(query.flight) : Promise.resolve([]),
  ]);
  const rows = schedule.status === "fulfilled" ? schedule.value : [];
  // A plane a schedule row already offers (Go to) is not listed twice.
  const listed = new Set(rows.map((r) => r.icao24).filter(Boolean));
  const hits = live.status === "fulfilled" ? live.value.filter((p) => !listed.has(p.icao24)) : [];
  return { rows, live: hits, error: searchError(schedule, live, rows, hits) };
}

/** The backend refuses a longer query. */
const MAX_FLIGHT_QUERY = 64;
/** Few enough that the Search button below stays in reach. */
const MAX_SUGGESTIONS = 5;

/** A simpler form of the backend's rules (LiveTextQuery), for the moment until its answer to the new text arrives. */
function stillMatches(p: LiveFlight, query: string): boolean {
  const compact = (s: string | null | undefined): string => (s ?? "").toUpperCase().replace(/[^A-Z0-9]/g, "");
  const q = compact(query);
  const flight = compact(p.callsign).replace(/^([A-Z]{3})0+([1-9]\d*[A-Z]*)$/, "$1$2"); // Iberia sends IBE0265 for its flight 265
  if ([p.callsign, flight, p.registration, p.model, p.operator].some((s) => compact(s).includes(q))) return true;
  return /^[A-Z0-9]{2}\d/.test(q) && flight.slice(3).startsWith(q.slice(2)); // "BA784" is BAW784
}

/**
 * The flight-number field, suggesting live planes by callsign, flight number,
 * registration, type or airline. In-memory on the backend (/api/flights/search), debounced by the
 * SearchBox; the schedule boards are asked only when the form is submitted.
 * It stays a plain text field to assistive tech, with a list it controls.
 */
function flightSuggestBox(status: HTMLElement, attach: (list: HTMLElement) => void, onChoose: (p: LiveFlight) => void, onEscape: () => void): SearchBox {
  return new SearchBox({
    inputAttrs: {
      type: "text",
      inputMode: "search",
      className: "flight-search-input",
      placeholder: "Flight number",
      maxlength: String(MAX_FLIGHT_QUERY),
      autocomplete: "off",
      "aria-label": "Flight number",
      "aria-autocomplete": "list",
      "aria-controls": "flight-suggestions",
    },
    listboxId: "flight-suggestions",
    optionIdPrefix: "flight-suggestion",
    suggestOnly: true,
    search: async (q) => (await searchFlights(q.toUpperCase())).slice(0, MAX_SUGGESTIONS),
    matches: stillMatches,
    aircraft: true,
    emptyText: (q) => `No live flight matches.${detailsNote(q)}${isFlightNumber(q) ? " Press Search to look in the schedule." : ""}`,
    status,
    attach,
    onChoose,
    onEscape,
  });
}

/**
 * The one search panel, behind the magnifier button (always shown inline on
 * desktop). A flight number, or a From/To route, searches the Swedavia
 * boards (/api/schedule/search): each hit can be watched, and offers Go to
 * once airborne. A flight number also lists live planes with that callsign
 * that no board knows. The airport box lists live planes to or from an
 * airport, anywhere. "Point at a plane" (pointPick.ts mounts into
 * .flight-search-pick) heads the panel, so it is never below the fold on a
 * phone; the watched flights come right after the hits.
 *
 * The watch list itself lives in the store (state/appState.ts), so the map
 * highlight, the departure toast and this panel read the same list and the
 * same background-polled schedule rows (watchFollow.ts).
 */
export function mount(root: HTMLElement, store: AppStore): () => void {
  let open = false; // the phone overlay; desktop always shows the panel
  // The phone overlay is modal: focus trapped, Escape closes, focus returns to the FAB (a11y.ts).
  let trap: ModalHandle | null = null;
  let rows: ScheduledFlight[] = [];
  let live: LiveFlight[] = [];
  let searchedDate = "";
  let message = "";
  let searchSeq = 0;
  let watched: WatchedFlight[] = store.get("watchedFlights");
  let status: Record<string, ScheduledFlight | null> = store.get("watchedStatus");
  let watchedDetails: Record<string, import("../api/flightApi").FlightDetails | null> = store.get("watchedDetails");
  // Which watched row's notification block is expanded; null when none is.
  let notifyOpen: string | null = null;
  // Set when a watch is added, so the next render brings its row into view
  // (the list is chronological: newest is last).
  let pendingScrollKey: string | null = null;

  const today = new Date().toLocaleDateString("sv-SE", { timeZone: "Europe/Stockholm" });
  const boxStatus = h("p", { className: "visually-hidden", role: "status" }); // one live region for both boxes
  const flightBox = flightSuggestBox(boxStatus, (list) => flightInput.after(list), chooseLive, onEscape);
  const flightInput = flightBox.input;
  const fromInput = h("input", { type: "text", className: "flight-search-from", placeholder: "From: LHR", "aria-label": "From airports" });
  const toInput = h("input", { type: "text", className: "flight-search-to", placeholder: "To: ARN", "aria-label": "To airports" });
  const dateInput = h("input", { type: "date", className: "flight-search-date", value: today, "aria-label": "Date" });

  // --- actions ---
  // Each closes the phone overlay first: it covers the map, and closing hands
  // focus back to the FAB, which the selection then moves on to the dossier (#421).
  function closeOnPhone(): void {
    if (isPhone()) closeControlPanel("search");
  }

  function clearBoxes(): void {
    flightBox.close();
    airportBox.reset();
    airportBox.input.value = "";
    airportBox.render();
    closeOnPhone();
  }

  function chooseLive(p: LiveFlight): void {
    clearBoxes();
    store.get("selectAircraft")(p);
  }

  function chooseAirport(ap: AirportSelection): void {
    clearBoxes();
    store.get("goToAirport")(ap);
  }

  function watch(f: ScheduledFlight): void {
    const w: WatchedFlight = { flightNumber: f.flightNumber, date: searchedDate, airport: f.airport, label: routeOf(f) };
    pendingScrollKey = watchKey(w);
    store.get("watchFlight")(w);
  }

  /** The bell's "Notify me" click: the only place a permission prompt appears. */
  async function enableNotifications(w: WatchedFlight): Promise<void> {
    let perm = notificationPermission();
    if (perm === "default") perm = await requestNotificationPermission();
    if (perm === "granted") setFlightEnabled(watchKey(w), true);
    renderWatched();
  }

  async function search(): Promise<void> {
    flightBox.close(); // the hits below answer the same text
    const query = searchQuery({ flight: flightInput.value.trim(), from: fromInput.value.trim(), to: toInput.value.trim(), date: dateInput.value });
    if (!query) {
      message = "Enter a flight number, or both From and To";
      return renderHits();
    }
    const seq = ++searchSeq;
    message = "Searching…";
    renderHits();
    const result = await runSearch(query);
    if (seq !== searchSeq) return; // a newer search has been sent since
    ({ rows, live } = result);
    searchedDate = query.date;
    message = result.error || (rows.length || live.length ? "" : nothingFound(query));
    renderHits();
  }

  // --- DOM ---
  const form = h(
    "form",
    { className: "flight-search-form", onSubmit: (e: Event) => { e.preventDefault(); void search(); } },
    flightInput, h("div", { className: "flight-search-or" }, "or route"), fromInput, toInput, dateInput,
    h("button", { type: "submit", className: "flight-search-submit" }, "Search"),
  );
  // role=status: a polite "Searching…", "No matching flights", a search error.
  // One element from mount whose text changes (#421): a live region inserted with its text is often missed.
  const messageEl = h("p", { className: "flight-search-message", role: "status" });
  const hits = h("div"); // rebuilt after a search or a watch change (the form keeps focus)
  const airportBox = airportSearchBox(boxStatus, (list) => airportEl.appendChild(list), { onChoose: chooseLive, onChooseAirport: chooseAirport }, onEscape);
  const airportEl = h("div", { className: "flight-search-airport" }, airportBox.input);
  const watchedEl = h("div", { className: "flight-search-watched" });
  const eyebrow = h("span", { className: "flight-search-eyebrow" }, "Query // Flight No.");
  const fab = h(
    "button",
    { type: "button", className: "flight-search-fab control-stack-button", "aria-controls": "flight-search-panel", onClick: () => toggleControlPanel("search") },
    searchIconSvg(),
  );
  const panel = h(
    "div",
    { id: "flight-search-panel", className: "flight-search-panel control-panel" },
    h("button", { type: "button", className: "flight-search-panel-close control-panel-close", onClick: () => closeControlPanel("search") }, "Close search ✕"),
    // pointPick.ts appends its "Point at a plane" button here, at the top of the panel.
    h("div", { className: "flight-search-pick" }),
    eyebrow,
    form,
    messageEl,
    hits,
    watchedEl,
    airportEl,
    boxStatus,
  );
  const container = h("div", { className: "flight-search" }, fab, panel);

  /** Escape takes the suggestions first, then the panel. */
  function onEscape(): void {
    if (flightBox.showing) return flightBox.close();
    if (!open && airportBox.showing) return airportBox.close(); // desktop, where the panel itself stays
    closeControlPanel("search");
  }

  // On to another field: the suggestions are done with. Not on the Search
  // button, which would move from under the pointer pressing it.
  form.addEventListener("focusin", (e) => {
    if (e.target !== flightInput && e.target instanceof HTMLInputElement) flightBox.leave();
  });

  // --- render: the shell, the hits and the watch list each only when their own
  // state changed, so a background poll or a selection never rebuilds (and drops
  // focus from) the hits ---
  function renderHits(): void {
    clear(hits);
    if (messageEl.textContent !== message) messageEl.textContent = message;
    if (!rows.length && !live.length) return;
    hits.appendChild(
      hitsList({
        rows,
        live,
        watched,
        date: searchedDate,
        onWatch: watch,
        onGotoRow: (f) => {
          closeOnPhone();
          store.get("goToFlight")(f);
        },
        onGotoLive: chooseLive,
      }),
    );
  }

  function renderWatched(): void {
    clear(watchedEl);
    if (store.get("profileState") === "signedOut") {
      watchedEl.append(h("p", { className: "flight-search-signin" }, "Sign in to watch flights."));
      return;
    }
    if (!watched.length) return;
    const list = h("ul", { className: "flight-search-watchlist" });
    let scrollTarget: HTMLElement | null = null;
    for (const w of watched) {
      const item = watchedItem(w);
      if (pendingScrollKey && watchKey(w) === pendingScrollKey) scrollTarget = item;
      list.appendChild(item);
    }
    watchedEl.append(h("div", { className: "flight-search-heading" }, `Watched flights (${watched.length})`), list);
    if (scrollTarget) scrollToNew(scrollTarget);
  }

  function watchedItem(w: WatchedFlight): HTMLElement {
    const key = watchKey(w);
    const flight = status[key] ?? null;
    const details = watchedDetails[key] ?? null;
    return watchedRow({
      w,
      flight,
      details,
      finished: isFinished(w, flight),
      notifyExpanded: notifyOpen === key,
      onBell: () => {
        notifyOpen = notifyOpen === key ? null : key;
        renderWatched();
      },
      onGoto: () => {
        closeOnPhone();
        store.get("goToWatched")(w);
      },
      onRemove: () => store.get("unwatchFlight")(w),
      notify: () => notifyBlock({ w, rerender: renderWatched, enable: (f) => void enableNotifications(f) }),
    });
  }

  /** Brings a fresh watch entry into the panel's own scroll box (phone overlay and desktop card alike). */
  function scrollToNew(target: HTMLElement): void {
    // "nearest": scrolls the panel, not the page, and does nothing when it already fits.
    target.scrollIntoView({ block: "nearest" });
    // The row grows a line once the poll fills its schedule detail, which can
    // clip it at the box's edge: keep it pinned until its status row lands.
    if (pendingScrollKey && pendingScrollKey in status) {
      pendingScrollKey = null;
      rescrollWhenSettled(target, panel);
    }
  }

  /** The phone overlay is a modal dialog; on desktop the same element is inline and carries neither. */
  function syncModal(): void {
    const modal = open && isPhone();
    if (modal && !trap) {
      for (const [name, value] of Object.entries(PANEL_MODAL_ATTRS)) panel.setAttribute(name, value);
      trap = activateModal(panel, { onEscape, returnTo: fab });
    } else if (!modal && trap) {
      trap.release();
      trap = null;
      for (const name of Object.keys(PANEL_MODAL_ATTRS)) panel.removeAttribute(name);
    }
  }

  /**
   * Where the watched flights sit (#551): on the desktop card above the search
   * form, so the flights you follow are always in view and the form scrolls
   * instead; on a phone below the hits, as before. A real DOM move, not CSS
   * order, so the focus order matches what is on screen.
   */
  function placeWatched(): void {
    const before = isPhone() ? airportEl : eyebrow;
    if (watchedEl.nextSibling !== before) panel.insertBefore(watchedEl, before);
  }

  function renderShell(): void {
    placeWatched();
    panel.classList.toggle("control-panel--open", open);
    panel.classList.toggle("flight-search-panel--open", open);
    renderFab(fab, watched.length, open);
    airportBox.syncInput();
    airportBox.render();
    syncModal();
  }

  /** The one place the open state is written; it goes through the shared stack so another panel never stays open underneath. */
  function setOpen(next: boolean): void {
    if (!next) {
      airportBox.open = false;
      if (open) flightBox.leave();
      else flightBox.close(); // desktop: the field is still there, maybe focused
    }
    open = next;
    renderShell();
  }

  // A tap outside on desktop drops both dropdowns (the stack closes the phone overlay).
  const removePointerDown = onPointerDownOutside(container, () => {
    if (flightBox.showing) flightBox.leave();
    if (open || !airportBox.open) return;
    airportBox.open = false;
    airportBox.render();
  });

  // A watch added or removed: the badge, the hits' Watch/Watching and the list.
  const unsubscribeWatched = store.subscribe("watchedFlights", (next) => {
    watched = next;
    renderShell();
    renderHits();
    renderWatched();
  });
  const unsubscribeProfile = store.subscribe("profileState", renderWatched);
  // A status refresh from the background poll (watchFollow.ts): only the list shows it.
  const unsubscribeStatus = store.subscribe("watchedStatus", (next) => {
    status = next;
    renderWatched();
  });
  const unsubscribeDetails = store.subscribe("watchedDetails", (next) => {
    watchedDetails = next;
    renderWatched();
  });

  // Crossing between the phone and desktop layouts moves the watched list too.
  const compact = window.matchMedia(COMPACT_QUERY);
  compact.addEventListener("change", placeWatched);

  renderShell();
  renderHits();
  renderWatched();
  root.appendChild(container);
  const unregister = registerControlPanel("search", { panel, button: fab, open: () => setOpen(true), close: () => setOpen(false) });
  return () => {
    unregister();
    unsubscribeWatched();
    unsubscribeProfile();
    unsubscribeStatus();
    unsubscribeDetails();
    compact.removeEventListener("change", placeWatched);
    removePointerDown();
    airportBox.dispose();
    flightBox.dispose();
    trap?.release();
    trap = null;
    container.remove();
  };
}
