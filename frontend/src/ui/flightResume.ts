import { fetchFlightLive } from "../api/flightApi";
import { forgetLastFlight, loadLastFlight, type LastFlight } from "../selection/lastFlight";
import type { AppStore } from "../state/appState";
import type { FlightPosition } from "../types/flight";
import { h, clear } from "./h";
import "../components/WatchToast.css";

const AUTO_HIDE_MS = 15_000;
/** Not heard from for this long, the flight is over or out of reach: nothing to go back to now. */
const MAX_SILENCE_MS = 60 * 60 * 1000;

/**
 * "You were following SAS123 — Resume": at the next visit, a small banner offers
 * the flight whose details were open (selection/lastFlight.ts). It never opens
 * by itself (a reload with it open does, by its address: ui/openLink.ts), and waits until the loading screen is gone. Resume selects the
 * plane where it is now; ✕ forgets the flight; left alone, the banner goes away
 * and the flight is offered again next time. A plane or airport opened
 * meanwhile, or a watched-flight banner (same place on screen), hides it.
 *
 * Not the resume dialog (ui/resumeDialog.ts): that one restarts paused polling.
 */
export function mount(root: HTMLElement, store: AppStore): () => void {
  const last = loadLastFlight();
  if (!last || store.get("pendingLink")) return () => {}; // a link says what to open

  const el = h("div", { className: "watch-toast flight-resume", role: "status", "aria-live": "polite" });
  el.hidden = true;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let asked = false;
  let done = false;

  const busy = (): boolean =>
    store.get("selectedId") !== null || store.get("airportDossier") !== null || store.get("watchNotice") !== null || store.get("departureToast") !== null;

  function stopTimer(): void {
    if (timer) clearTimeout(timer);
    timer = null;
  }

  function finish(): void {
    done = true;
    stopTimer();
    unsubscribe();
    el.remove();
  }

  // As watchToast.ts: never out from under a keyboard user.
  function restartCountdown(): void {
    stopTimer();
    if (!done) timer = setTimeout(finish, AUTO_HIDE_MS);
  }
  el.addEventListener("focusin", stopTimer);
  el.addEventListener("focusout", restartCountdown);

  function offer(p: FlightPosition, name: string): void {
    clear(el);
    el.hidden = false;
    el.append(
      h("span", { className: "watch-toast-text" }, `Last open: ${name}`),
      h(
        "button",
        {
          type: "button",
          className: "watch-toast-go",
          "aria-label": `Resume ${name}`,
          onClick: () => {
            finish();
            store.get("selectAircraft")(p);
          },
        },
        "Resume",
      ),
      h(
        "button",
        {
          type: "button",
          className: "watch-toast-close",
          "aria-label": "Dismiss",
          onClick: () => {
            forgetLastFlight();
            finish();
          },
        },
        "✕",
      ),
    );
    restartCountdown();
  }

  async function ask(flight: LastFlight): Promise<void> {
    const p = await fetchFlightLive(flight.icao24).catch(() => undefined);
    if (done) return;
    if (p === undefined) return finish(); // no answer now: still there next time
    // The plane is gone, or already flies as something else.
    if (p === null || (p.callsign?.trim() ?? "") !== flight.callsign) {
      forgetLastFlight();
      return finish();
    }
    if (Date.now() - new Date(p.observedAt).getTime() > MAX_SILENCE_MS) return finish();
    offer(p, flight.callsign || flight.icao24.toUpperCase());
  }

  function sync(): void {
    if (busy()) return finish();
    if (asked || !store.get("firstLoadDone") || !store.get("basemapReady")) return;
    asked = true;
    void ask(last!);
  }

  const unsubscribe = store.subscribeMany(["firstLoadDone", "basemapReady", "selectedId", "airportDossier", "watchNotice", "departureToast"], sync);
  root.appendChild(el);
  sync();
  return finish;
}
