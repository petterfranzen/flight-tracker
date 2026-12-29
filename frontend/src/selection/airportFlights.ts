import type { AppStore } from "../state/appState";
import { fetchAirportFlights } from "../api/flightApi";

/** How often an open airport sheet refreshes its lists (well under the server's hourly limit per client). */
const REFRESH_MS = 60_000;

/**
 * Keeps `airportFlights` in step with the open airport: cleared and fetched
 * when one is selected, refreshed while its sheet is open and the page is
 * visible. A failed refresh keeps the lists already shown.
 */
export function wireAirportFlights(store: AppStore): void {
  let code: string | null = null;
  let timer: ReturnType<typeof setInterval> | null = null;

  async function load(): Promise<void> {
    const wanted = code;
    if (!wanted) return;
    const flights = await fetchAirportFlights(wanted).catch(() => null);
    if (code !== wanted) return; // closed, or another airport by now
    if (flights) store.set("airportFlights", flights);
    else if (!store.get("airportFlights")) store.set("airportFlights", "failed");
  }

  store.subscribe("airportDossier", (airport) => {
    const next = airport?.code ?? null;
    if (next === code) return;
    code = next;
    if (timer) clearInterval(timer);
    timer = null;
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
