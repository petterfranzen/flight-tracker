import { flightStateText } from "./flightStateText";
import type { AirportSelection, LiveFlight } from "../types/flight";
import { routeCodes, routeNames } from "./routeText";
import { h, clear, type Attrs } from "./h";

const DEBOUNCE_MS = 250;

/** A row of the list: a flight, or (the airport box's first row) the airport itself. */
export type SearchResult = LiveFlight | AirportSelection;

const isFlight = (r: SearchResult): r is LiveFlight => "icao24" in r;

/** The configuration of a SearchBox (the flight-search panel's airport box). */
export interface SearchBoxConfig {
  /** Attributes of the text input (its `aria-controls` must name `listboxId`). */
  inputAttrs: Attrs;
  listboxId: string;
  /** Result rows get the ids `<optionIdPrefix>-<index>`. */
  optionIdPrefix: string;
  search: (query: string) => Promise<SearchResult[]>;
  /** A stable, visually hidden live region for "Searching…" / "No matching flights" / "3 suggestions"; the owner puts it in the document once. */
  status: HTMLElement;
  /** Puts the results list in the document; called when it opens while detached. */
  attach: (list: HTMLElement) => void;
  onChoose: (p: LiveFlight) => void;
  /** Picking an airport row; needed where `search` returns one. */
  onChooseAirport?: (ap: AirportSelection) => void;
  onEscape: () => void;
  /**
   * The input is a form field that also works on its own: the list only
   * suggests. Nothing is preselected (Enter submits the form unless the arrow
   * keys picked a row), and it is not shown while the first results are on their way.
   */
  suggestOnly?: boolean;
  /** Rows also spell out the airports of the route, on a line of their own. */
  airportNames?: boolean;
  /** Rows also say what flies: airline, type and registration, on a line of their own (the registration in place of the ICAO24 when there is no route). */
  aircraft?: boolean;
  /** What to say when a search found no flight (default "No matching flights"). A `suggestOnly` list then shows it too. */
  emptyText?: (query: string) => string;
  /** Fewer characters than this are not searched for, and open no list (default 1). */
  minLength?: number;
  /** Whether a flight still answers the text being typed: the others go at once, not when the new results arrive. */
  matches?: (p: LiveFlight, query: string) => boolean;
}

const ARROW_STEP: ReadonlyMap<string, number> = new Map([
  ["ArrowDown", 1],
  ["ArrowUp", -1],
]);

function resultLabel(p: LiveFlight): string {
  return p.callsign?.trim() || p.icao24.toUpperCase();
}

/** "Emirates · Airbus A380 861 · A6-EUV", as much of it as is known. */
export const aircraftText = (...known: (string | null | undefined)[]): string => known.filter(Boolean).join(" · ");

function airportCells(ap: AirportSelection): HTMLElement[] {
  return [h("span", { className: "flight-search-callsign" }, ap.name), h("span", { className: "flight-search-route" }, ap.code)];
}

function setActiveRow(listEl: HTMLElement, activeIdx: number): void {
  listEl.querySelectorAll("[role=option]").forEach((child, i) => {
    const isActive = i === activeIdx;
    child.classList.toggle("flight-search-option--active", isActive);
    child.setAttribute("aria-selected", String(isActive));
  });
}

// The visible row in the dropdown. Screen readers hear the same text from
// SearchBoxConfig.status instead: a live region inserted together with its text
// (this row is rebuilt on every render) is not reliably announced (#421).
function statusRow(text: string): HTMLElement {
  return h("li", { className: "flight-search-status", "aria-hidden": "true" }, text);
}

/**
 * One combobox of the flight-search panel: a text input, its debounced
 * query, and the results listbox with keyboard navigation. The airport box
 * is one; the flight-number field is another, as suggestions only: its form
 * searches the schedule on submit (see flightSearch.ts).
 */
export class SearchBox {
  readonly input: HTMLInputElement;
  readonly list: HTMLElement;
  query = "";
  open = false;
  private results: SearchResult[] = [];
  private loading = false;
  /** The results answer the text as it stands: not still on their way, and the request did not fail. */
  private answered = false;
  private activeIndex = -1;
  private requestSeq = 0;
  private debounceTimer: ReturnType<typeof setTimeout> | null = null;
  /** Closed only because the user went elsewhere (`leave`): the next focus asks again. */
  private left = false;

  constructor(private readonly config: SearchBoxConfig) {
    this.list = h("ul", { className: "flight-search-results", role: "listbox", id: config.listboxId });
    this.input = h("input", config.inputAttrs);
    this.input.addEventListener("input", () => {
      this.query = this.input.value;
      this.open = true;
      this.runQuery();
      this.render();
    });
    this.input.addEventListener("focus", () => {
      this.open = true;
      if (this.left) this.runQuery();
      else this.render();
    });
    this.input.addEventListener("keydown", (e) => this.onKeydown(e));
  }

  /** Back to an empty, closed box (after a selection). Does not render. */
  reset(): void {
    this.query = "";
    this.results = [];
    this.answered = false;
    this.open = false;
    this.activeIndex = -1;
  }

  /** Closes the list and drops a query still on its way; the text stays. */
  close(): void {
    if (this.debounceTimer) clearTimeout(this.debounceTimer);
    this.requestSeq++;
    this.left = false;
    this.loading = false;
    this.answered = false;
    this.results = [];
    this.open = false;
    this.activeIndex = -1;
    this.render();
  }

  /**
   * `close`, but coming back to the field brings the suggestions back. Not
   * after Escape, a search or a pick: the browser also refocuses the field
   * when its window does, and the list would open again by itself.
   */
  leave(): void {
    this.close();
    this.left = true;
  }

  /** The list is on screen. */
  get showing(): boolean {
    return this.open && this.searchable(this.query.trim()) && (!this.config.suggestOnly || this.results.length > 0 || this.answered);
  }

  private searchable(trimmed: string): boolean {
    return trimmed.length >= (this.config.minLength ?? 1);
  }

  /** Writes the query back to the input if something else changed it. */
  syncInput(): void {
    if (this.input.value !== this.query) this.input.value = this.query;
  }

  dispose(): void {
    if (this.debounceTimer) clearTimeout(this.debounceTimer);
  }

  render(): void {
    const showDropdown = this.showing;
    clear(this.list);
    if (showDropdown) this.fillList();
    else this.list.remove();
    this.syncStatus(showDropdown);
    // aria-expanded belongs to a combobox; a plain text field has none.
    if (!this.config.suggestOnly) this.input.setAttribute("aria-expanded", String(showDropdown));
    if (this.activeIndex >= 0 && showDropdown) this.input.setAttribute("aria-activedescendant", this.optionId(this.activeIndex));
    else this.input.removeAttribute("aria-activedescendant");
  }

  /** The hidden live region (#421): only its text changes, so it is announced. Empty while the dropdown is closed. */
  private syncStatus(showDropdown: boolean): void {
    const statusText = (showDropdown && (this.statusText() ?? this.suggestionCount())) || "";
    const { status } = this.config;
    if (status.textContent !== statusText) status.textContent = statusText;
  }

  /** Suggestions come unasked beside a plain text field, so their arrival is announced. */
  private suggestionCount(): string {
    if (!this.config.suggestOnly) return "";
    return this.results.length === 1 ? "1 suggestion" : `${this.results.length} suggestions`;
  }

  private optionId(i: number): string {
    return `${this.config.optionIdPrefix}-${i}`;
  }

  private runQuery(): void {
    if (this.debounceTimer) clearTimeout(this.debounceTimer);
    const trimmed = this.query.trim();
    const seq = ++this.requestSeq;
    this.left = false;
    this.loading = this.searchable(trimmed);
    this.answered = false;
    if (!this.loading) this.results = [];
    // Rows of the previous text stay until the new ones arrive, as far as they
    // answer the new text too, but none stays picked.
    const { matches } = this.config;
    if (matches) this.results = this.results.filter((r) => isFlight(r) && matches(r, trimmed));
    if (this.config.suggestOnly) this.activeIndex = -1;
    this.render();
    if (this.loading) this.debounceTimer = setTimeout(() => this.fetchResults(trimmed, seq), DEBOUNCE_MS);
  }

  private fetchResults(trimmed: string, seq: number): void {
    this.config
      .search(trimmed)
      .then((list) => {
        this.setResults(seq, list);
        if (seq === this.requestSeq) this.answered = true;
      })
      .catch(() => this.setResults(seq, []))
      .finally(() => {
        if (seq === this.requestSeq) this.loading = false;
        this.render();
      });
  }

  /** Takes a response, unless a newer query has been sent since. */
  private setResults(seq: number, list: SearchResult[]): void {
    if (seq !== this.requestSeq) return;
    this.results = list;
    this.list.scrollTop = 0;
    this.activeIndex = list.length > 0 && !this.config.suggestOnly ? 0 : -1;
  }

  private onKeydown(e: KeyboardEvent): void {
    if (e.key === "Escape") {
      this.config.onEscape();
      return;
    }
    if (!this.open || this.results.length === 0) return;
    if (e.key === "Enter") {
      if (this.config.suggestOnly && this.activeIndex < 0) return; // the form's submit
      e.preventDefault();
      this.choose(this.results[this.activeIndex] ?? this.results[0]);
      return;
    }
    const step = ARROW_STEP.get(e.key);
    if (step === undefined) return;
    e.preventDefault();
    const from = this.activeIndex < 0 && step < 0 ? 0 : this.activeIndex; // up from no row: the last one
    this.activate((from + step + this.results.length) % this.results.length);
    // The list scrolls: the picked row must be on screen, Enter opens it.
    this.list.children[this.activeIndex]?.scrollIntoView({ block: "nearest" });
  }

  private choose(r: SearchResult): void {
    if (isFlight(r)) this.config.onChoose(r);
    else this.config.onChooseAirport?.(r);
  }

  /** Marks a row as the picked one, on the rows that are there. */
  private activate(i: number): void {
    this.activeIndex = i;
    setActiveRow(this.list, i);
    this.input.setAttribute("aria-activedescendant", this.optionId(i));
  }

  private fillList(): void {
    if (!this.list.parentElement) this.config.attach(this.list);
    this.results.forEach((r, i) => this.list.append(this.resultRow(r, i)));
    const status = this.statusText();
    if (status) this.list.append(statusRow(status));
  }

  /** What to say when there is no flight to list; an airport row may still stand above it. */
  private statusText(): string | null {
    if (this.results.some(isFlight)) return null;
    if (this.loading) return "Searching…";
    return this.config.emptyText?.(this.query.trim()) ?? "No matching flights";
  }

  private resultRow(r: SearchResult, i: number): HTMLElement {
    const active = i === this.activeIndex;
    return h(
      "li",
      {
        id: this.optionId(i),
        role: "option",
        "aria-selected": String(active),
        className: `flight-search-option${active ? " flight-search-option--active" : ""}`,
        // Updates only the active/aria-selected state on the existing rows
        // (no rebuild): a hover is exactly the moment Playwright's own
        // click() sequence is mid-flight (it hovers before it clicks), and
        // replacing the list's DOM nodes out from under a real, in-flight
        // pointer sequence loses the click entirely — confirmed live (a
        // synthetic in-page click always reached `choose`; a real
        // Playwright `.click()` on this same element never did, until this
        // handler stopped rebuilding the list on every hover).
        // On mousemove, not mouseenter: the arrow keys scroll the list, and a
        // row passing under a resting pointer must not take the pick.
        onMousemove: () => {
          if (this.activeIndex !== i) this.activate(i);
        },
        onMousedown: (e: MouseEvent) => e.preventDefault(),
        onClick: () => this.choose(r),
      },
      ...(isFlight(r) ? this.flightCells(r) : airportCells(r)),
    );
  }

  private flightCells(p: LiveFlight): (HTMLElement | null)[] {
    const route = routeCodes(p);
    const details = (this.config.airportNames && routeNames(p)) || (this.config.aircraft && aircraftText(p.operator, p.model, route && p.registration)) || null;
    // One the map no longer draws: choosing it shows where it was last heard from.
    const lastSeen = p.flightStatus?.state === "UNKNOWN" ? flightStateText(p.flightStatus, Date.now()) : null;
    const more = [details, lastSeen].filter(Boolean).join(" · ");
    return [
      h("span", { className: "flight-search-callsign" }, resultLabel(p)),
      route ? h("span", { className: "flight-search-route" }, route) : h("span", { className: "flight-search-icao" }, ((this.config.aircraft && p.registration) || p.icao24).toUpperCase()),
      more ? h("span", { className: "flight-search-airports" }, more) : null,
    ];
  }
}
