import type { FlightDetails, FlightEnd, ScheduledFlight } from "../api/flightApi";
import type { LiveFlight } from "../types/flight";
import { watchKey, type WatchedFlight } from "../watchlist";
import { notDepartedYet, watchDetail } from "../watchStatus";
import { NOTIFY_ENABLED, notificationPermission, showOsNotification } from "../notify/notifier";
import { notifyStateFor, setFlightEnabled } from "../notify/state";
import { aircraftText } from "./searchBox";
import { h } from "./h";

/** Builders for flightSearch.ts: pure DOM fragments, no panel state. */

const timeOf = (iso: string | null): string =>
  iso ? new Date(iso).toLocaleTimeString("sv-SE", { hour: "2-digit", minute: "2-digit", timeZone: "Europe/Stockholm" }) : "–";

/** 24 h Stockholm time, like every other time in the app (the airport's own offset is not in the API). */
const localTime = timeOf;

/** Delay in minutes between scheduled and a later time (revised or actual), or null when the later time is not later. */
const delayMinutes = (scheduled: string | null, later: string | null): number | null => {
  if (!scheduled || !later) return null;
  const delta = new Date(later).getTime() - new Date(scheduled).getTime();
  return delta > 0 ? Math.round(delta / 60_000) : null;
};

/** The best time to show for one flight end: actual > revised > scheduled. */
const bestTime = (end: FlightEnd | null): string | null =>
  end === null ? null : (end.actual ?? end.revised ?? end.scheduled);

/** One compact line for a flight end: "dep ARN 12:05 → 12:20 (+15) · T5 · gate D18". */
function endLine(label: string, end: FlightEnd | null): string {
  if (!end) return "";
  const iata = end.iata ?? "?";
  const sched = end.scheduled;
  const best = bestTime(end);
  const delay = sched && best ? delayMinutes(sched, best) : null;
  const timePart = sched
    ? `${localTime(sched)}${best && best !== sched ? ` → ${localTime(best)}${delay ? ` (+${delay})` : ""}` : ""}`
    : "–";
  const parts = [`${label} ${iata} ${timePart}`];
  if (end.terminal) parts.push(`T${end.terminal}`);
  if (end.gate) parts.push(`gate ${end.gate}`);
  return parts.join(" · ");
}

/**
 * The status to show for a flight. The board can lag the plane: one we see in
 * the air is not "Scheduled", whatever the board still says.
 */
const boardStatus = (status: string | null, airborne: boolean): string | null =>
  airborne && notDepartedYet(status) ? "in the air now" : status;

/** The aircraft line: "B738 · EI-ABC · Scheduled" — each part only when known. */
function aircraftLine(d: FlightDetails, airborne: boolean): string {
  const parts: string[] = [];
  if (d.aircraftModel) parts.push(d.aircraftModel);
  if (d.registration) parts.push(d.registration);
  const status = boardStatus(d.status, airborne);
  if (status) parts.push(status);
  return parts.join(" · ");
}

/** Build the detail lines DOM for a watched flight from its FlightDetails. */
function detailsDom(d: FlightDetails, airborne: boolean): DocumentFragment {
  const f = document.createDocumentFragment();
  const dep = endLine("dep", d.departure);
  const arr = endLine("arr", d.arrival);
  const ac = aircraftLine(d, airborne);
  if (dep) f.appendChild(h("span", { className: "flight-search-detail-data" }, dep));
  if (arr) f.appendChild(h("span", { className: "flight-search-detail-data" }, arr));
  if (ac) f.appendChild(h("span", { className: "flight-search-detail-ac" }, ac));
  return f;
}

export function describe(f: ScheduledFlight): string {
  const est = f.estimated && f.estimated !== f.scheduled ? ` → est ${timeOf(f.estimated)}` : "";
  const gate = f.gate ? ` · gate ${f.gate}` : "";
  return `${f.direction === "arrivals" ? "arr" : "dep"} ${timeOf(f.scheduled)}${est}${gate} · ${boardStatus(f.status, isAirborne(f)) ?? "no status"}`;
}

export const routeOf = (f: ScheduledFlight): string => `${f.departureIata ?? "?"} → ${f.arrivalIata ?? "?"}`;

const BELL_SVG =
  '<svg viewBox="0 0 24 24"><path d="M12 22a2.2 2.2 0 0 0 2.2-2.2h-4.4A2.2 2.2 0 0 0 12 22zm7-5.2V11a7 7 0 0 0-5.2-6.8V3.5a1.8 1.8 0 0 0-3.6 0v.7A7 7 0 0 0 5 11v5.8L3.5 18v1h17v-1z"/></svg>';

export interface HitsOptions {
  /** Schedule rows (the Swedavia boards), each with Watch and, once airborne, Go to. */
  rows: ScheduledFlight[];
  /** Live aircraft that matched and that no schedule row already lists. */
  live: LiveFlight[];
  watched: WatchedFlight[];
  /** The board date the rows were searched for. */
  date: string;
  onWatch: (f: ScheduledFlight) => void;
  onGotoRow: (f: ScheduledFlight) => void;
  onGotoLive: (p: LiveFlight) => void;
}

/** "Go to", named for its flight: a list can hold several. */
const gotoButton = (flight: string, onClick: () => void): HTMLElement =>
  h("button", { type: "button", className: "flight-search-goto", "aria-label": `Go to ${flight}`, onClick }, "Go to");

/** A schedule row is in the air on a known aircraft, so Go to can find it. */
const isAirborne = (f: ScheduledFlight | null): boolean => !!(f?.airborne && f.icao24);

function scheduleHit(f: ScheduledFlight, watching: boolean, o: HitsOptions): HTMLElement {
  return h("li", { className: "flight-search-hit" },
    h("span", { className: "flight-search-name" }, `${f.flightNumber} ${routeOf(f)}`),
    h("span", { className: "flight-search-detail" }, describe(f)),
    h("div", { className: "flight-search-actions" },
      h("button", { type: "button", className: "flight-search-watch", disabled: watching, onClick: () => o.onWatch(f) }, watching ? "Watching" : "Watch"),
      isAirborne(f) ? gotoButton(f.flightNumber, () => o.onGotoRow(f)) : null,
    ),
  );
}

function liveHit(p: LiveFlight, o: HitsOptions): HTMLElement {
  const name = p.callsign?.trim() || p.icao24.toUpperCase();
  return h("li", { className: "flight-search-hit flight-search-hit--live" },
    h("span", { className: "flight-search-name" }, name),
    h("span", { className: "flight-search-detail" }, `${p.onGround ? "on the ground now" : "in the air now"} · ${aircraftText(p.model, p.registration) || p.icao24.toUpperCase()}`),
    h("div", { className: "flight-search-actions" }, gotoButton(name, () => o.onGotoLive(p))),
  );
}

/** The search hits: schedule rows first (Watch, disabled once watched), then live-only planes. */
export function hitsList(o: HitsOptions): HTMLElement {
  const list = h("ul", { className: "flight-search-hits" });
  for (const f of o.rows) {
    const key = watchKey({ flightNumber: f.flightNumber, date: o.date, airport: f.airport });
    list.appendChild(scheduleHit(f, o.watched.some((w) => watchKey(w) === key), o));
  }
  for (const p of o.live) list.appendChild(liveHit(p, o));
  return list;
}

export interface WatchedRowOptions {
  w: WatchedFlight;
  flight: ScheduledFlight | null;
  details: FlightDetails | null;
  /** A past-day flight whose status is over: the row is "finished" and dimmed. */
  finished: boolean;
  notifyExpanded: boolean;
  onBell: () => void;
  onGoto: () => void;
  onRemove: () => void;
  notify: () => HTMLElement;
}

function bellIcon(): HTMLElement {
  const span = h("span", { className: "flight-search-bell-icon", "aria-hidden": "true" });
  span.innerHTML = BELL_SVG;
  return span;
}

function bellButton(o: WatchedRowOptions): HTMLElement | null {
  if (!NOTIFY_ENABLED) return null;
  const notifyOn = !!notifyStateFor(watchKey(o.w)).enabled;
  return h(
    "button",
    {
      type: "button",
      className: `flight-search-bell${notifyOn ? " flight-search-bell--on" : ""}`,
      "aria-label": `Notifications for ${o.w.flightNumber}`,
      "aria-expanded": String(o.notifyExpanded),
      onClick: o.onBell,
    },
    bellIcon(),
  );
}

function gotoOrGround(o: WatchedRowOptions): HTMLElement {
  if (isAirborne(o.flight)) return gotoButton(o.w.flightNumber, o.onGoto);
  const text = o.finished ? "finished" : watchDetail(o.flight);
  return h("span", { className: `flight-search-ground${o.finished ? " flight-search-ground--finished" : ""}` }, text);
}

/** One watched flight: name, schedule detail, Go to / bell / remove. */
export function watchedRow(o: WatchedRowOptions): HTMLElement {
  const { w, flight } = o;
  return h("li", { className: `flight-search-item${o.finished ? " flight-search-item--finished" : ""}` },
    h("span", { className: "flight-search-name" }, `${w.flightNumber} ${w.label} - ${w.date}`),
    o.details ? detailsDom(o.details, isAirborne(flight)) : h("span", { className: "flight-search-detail" }, flight ? describe(flight) : "no data yet"),
    h("div", { className: "flight-search-actions" },
      gotoOrGround(o),
      bellButton(o),
      h("button", { type: "button", className: "flight-search-remove", "aria-label": `Stop watching ${w.flightNumber}`, onClick: o.onRemove }, "✕"),
    ),
    o.notifyExpanded ? o.notify() : null,
  );
}

type Permission = ReturnType<typeof notificationPermission>;

function notifyStatusLine(perm: Permission, enabled: boolean): string {
  if (perm === "unsupported") return "Notifications: not supported here";
  if (perm === "denied") return "Notifications: blocked in your browser — the in-app banner still works.";
  return enabled ? "Notifications: on" : "Notifications: not enabled for this flight";
}

export interface NotifyBlockOptions {
  w: WatchedFlight;
  /** Re-render the panel after a setting changed. */
  rerender: () => void;
  /** The "Notify me" click (may prompt for permission). */
  enable: (w: WatchedFlight) => void;
}

const notifyAction = (label: string, onClick: () => void): HTMLElement =>
  h("button", { type: "button", className: "flight-search-notify-action", onClick }, label);

function notifyActions({ w, rerender, enable }: NotifyBlockOptions, perm: Permission, enabled: boolean): HTMLElement[] {
  const key = watchKey(w);
  if (!enabled) {
    return perm === "granted" || perm === "default" ? [notifyAction("Notify me", () => enable(w))] : [];
  }
  const actions = [notifyAction("Turn off", () => { setFlightEnabled(key, false); rerender(); })];
  if (perm === "granted") {
    actions.push(notifyAction("Send a test notification", () => { void showOsNotification("Netwatch Skygrid", `Test notification for ${w.flightNumber}.`, { key }); }));
  }
  return actions;
}

/** The consent copy and the permission states from #82 design §5. */
export function notifyBlock(o: NotifyBlockOptions): HTMLElement {
  const perm = notificationPermission();
  const enabled = !!notifyStateFor(watchKey(o.w)).enabled;
  const ios = /iPad|iPhone|iPod/.test(navigator.userAgent);
  const actions = notifyActions(o, perm, enabled);
  return h(
    "div",
    { className: "flight-search-notify" },
    h("p", { className: "flight-search-notify-copy" }, "Notifications appear while this site is open — a background tab is fine, a closed browser is not."),
    ios ? h("p", { className: "flight-search-notify-copy" }, "On iPhone, add this site to your Home Screen first.") : null,
    h("p", { className: "flight-search-notify-status" }, notifyStatusLine(perm, enabled)),
    actions.length ? h("div", { className: "flight-search-notify-actions" }, ...actions) : null,
  );
}

/**
 * After the first scroll: keep the fresh entry pinned once its status row has
 * landed, checking again after the layout settles in case the text wrapped late.
 */
export function rescrollWhenSettled(target: HTMLElement, box: HTMLElement): void {
  requestAnimationFrame(() => {
    if (!target.isConnected) return;
    const itemBox = target.getBoundingClientRect();
    const panelBox = box.getBoundingClientRect();
    if (itemBox.bottom > panelBox.bottom + 1 || itemBox.top < panelBox.top - 1) {
      target.scrollIntoView({ block: "nearest" });
    }
  });
}

export interface SearchInput {
  flight: string;
  from: string;
  to: string;
  date: string;
}

/** The /api/schedule/search query for the form, or null when it is incomplete. */
export function searchQuery({ flight, from, to, date }: SearchInput): { flight?: string; from?: string; to?: string; date: string } | null {
  if (flight) return { flight, from: undefined, to: undefined, date };
  if (!from || !to) return null;
  return { flight: undefined, from, to, date };
}
