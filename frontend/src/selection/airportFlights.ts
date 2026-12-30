import type { AppStore } from "../state/appState";
import type { AirportFlight, AirportFlights } from "../types/flight";
import { fetchAirportFlights } from "../api/flightApi";

/** How often an open airport sheet refreshes its lists (well under the server's hourly limit per client). */
const REFRESH_MS = 60_000;

/** The rows stay where they are this long after a finger or the mouse has left the lists. */
const SETTLE_MS = 2_000;

/** The flights as shown, with their news: nothing moves, joins or leaves. */
function inShownOrder(shown: AirportFlight[], fresh: AirportFlight[]): AirportFlight[] {
  const byId = new Map(fresh.map((f) => [f.icao24, f]));
  return shown.map((f) => byId.get(f.icao24) ?? f);
}

/**
 * Follows whether a finger or the mouse is on the lists. `isHeld` stays true for SETTLE_MS after
 * it has left, then `onRelease` runs. `isTouched` is only the finger.
 */
function watchLists(onRelease: () => void): { isHeld: () => boolean; isTouched: () => boolean } {
  let hovered = false;
  /** What the finger went down on; gone from the page, it can no longer say when the finger lifts. */
  let touchedEl: Element | null = null;
  let settling: ReturnType<typeof setTimeout> | null = null;
  const inLists = (target: EventTarget | null): target is Element => target instanceof Element && target.closest(".details-panel-flights") !== null;
  const isTouched = () => touchedEl?.isConnected ?? false;

  function change(nowHovered: boolean, nowTouched: Element | null): void {
    const was = hovered || touchedEl !== null;
    hovered = nowHovered;
    touchedEl = nowTouched;
    const is = hovered || touchedEl !== null;
    if (is && settling) {
      clearTimeout(settling);
      settling = null;
    }
    if (was && !is) {
      settling = setTimeout(() => {
        settling = null;
        onRelease();
      }, SETTLE_MS);
    }
  }

  document.addEventListener("pointerover", (e) => {
    if (e.pointerType !== "touch") change(inLists(e.target), touchedEl);
  });
  document.documentElement.addEventListener("pointerleave", () => change(false, touchedEl));
  // Not pointer events: those are cancelled when a touch starts to scroll.
  const onTouch = (e: TouchEvent) => change(hovered, Array.from(e.touches, (t) => t.target).find(inLists) ?? null);
  for (const type of ["touchstart", "touchend", "touchcancel"] as const) document.addEventListener(type, onTouch, { passive: true });

  return { isHeld: () => hovered || isTouched() || settling !== null, isTouched };
}

/**
 * Keeps `airportFlights` in step with the open airport: cleared and fetched
 * when one is selected, refreshed while its sheet is open and the page is
 * visible. A failed refresh keeps the lists already shown. While a finger or the
 * mouse is on the lists, their rows keep their places (watchLists).
 */
export function wireAirportFlights(store: AppStore): void {
  let code: string | null = null;
  let timer: ReturnType<typeof setInterval> | null = null;

  /** The latest answer, while the lists don't show it in full. */
  let waiting: AirportFlights | null = null;
  const lists = watchLists(show);

  function show(): void {
    // Under a finger not even the text is redrawn: the tap would be lost.
    if (!waiting || lists.isTouched()) return;
    const shown = store.get("airportFlights");
    if (lists.isHeld() && shown && shown !== "failed") {
      store.set("airportFlights", { ...shown, departures: inShownOrder(shown.departures, waiting.departures), arrivals: inShownOrder(shown.arrivals, waiting.arrivals) });
      return;
    }
    store.set("airportFlights", waiting);
    waiting = null;
  }

  async function load(): Promise<void> {
    const wanted = code;
    if (!wanted) return;
    const flights = await fetchAirportFlights(wanted).catch(() => null);
    if (code !== wanted) return; // closed, or another airport by now
    const shown = store.get("airportFlights");
    if (flights) waiting = flights;
    // Shown again, so that what has gone quiet since says so.
    else if (shown && shown !== "failed") waiting ??= { ...shown };
    else store.set("airportFlights", "failed");
    show();
  }

  store.subscribe("airportDossier", (airport) => {
    const next = airport?.code ?? null;
    if (next === code) return;
    code = next;
    if (timer) clearInterval(timer);
    timer = null;
    waiting = null;
    store.set("airportFlights", null);
    if (!code) return;
    void load();
    timer = setInterval(() => {
      if (!document.hidden) void load();
    }, REFRESH_MS);
  });
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden) void load();
  });
}
