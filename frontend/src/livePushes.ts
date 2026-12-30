import type { AppStore } from "./state/appState";
import type { FlightPosition, LiveMarker } from "./types/flight";
import { frameAdvances, inBounds, padBounds, type AsOfMarker } from "./map/asOf";
import type { TrafficState } from "./map/traffic";

/**
 * The live push feed: WebSocket frames coalesced per aircraft and applied in
 * one render at most every WS_FLUSH_MS, and the fill window's held arrivals,
 * split out of boot() with their comments.
 *
 * Inert at construction: no timer starts until the first frame. The store,
 * the traffic state and the constants arrive through `deps`; the aircraft
 * render and the trail through arrow callbacks, so this module keeps no
 * import of main.ts or of the other split-out modules.
 */
export interface LivePushesDeps {
  store: AppStore;
  traffic: TrafficState;
  renderAircraftLayer: () => void;
  /** A frame for the selected plane: extends the trail. */
  appendTrail: (p: LiveMarker) => void;
  CLUSTER_FETCH_MAX_ZOOM: number;
  RENDER_MARGIN: number;
  WS_FLUSH_MS: number;
  FILL_QUIET_MS: number;
  FILL_MAX_MS: number;
}

export interface LivePushes {
  /** One LiveFrame from the feed. */
  onLivePush: (p: FlightPosition) => void;
  /** Drops the held frames and their release timer (next snapshot, view change, feed reconnect). */
  clearArrivals: () => void;
}

export function createLivePushes(deps: LivePushesDeps): LivePushes {
  const { store, traffic, renderAircraftLayer, appendTrail, CLUSTER_FETCH_MAX_ZOOM, RENDER_MARGIN, WS_FLUSH_MS, FILL_QUIET_MS, FILL_MAX_MS } = deps;

  let arrivalTimer: ReturnType<typeof setTimeout> | null = null;
  const pendingWs = new Map<string, FlightPosition>();
  let wsFlushTimer: ReturnType<typeof setTimeout> | null = null;

  // Updates are kept for everything renderAircraftLayer draws: the view plus
  // its RENDER_MARGIN. Filtering to the bare view left aircraft in the
  // margin frozen at their last snapshot, so a pan brought them on screen
  // at old positions.
  function inDrawnArea(p: LiveMarker): boolean {
    if (traffic.zoom < CLUSTER_FETCH_MAX_ZOOM || !traffic.bounds) return false;
    return inBounds(padBounds(traffic.bounds, RENDER_MARGIN), p.latitude, p.longitude);
  }

  // A plane this map already has is followed out of the drawn area: ignoring the
  // report that takes it out left it standing still inside the edge.
  function isKnown(p: LiveMarker): boolean {
    return traffic.zoom >= CLUSTER_FETCH_MAX_ZOOM && (traffic.positions.has(p.icao24) || traffic.arrivals.has(p.icao24));
  }

  function onLivePush(p: FlightPosition): void {
    // The server filters by the last viewport *anyone* reported (one shared
    // viewport, see ViewportService) — keep only what this map is showing
    // as individual markers, planes leaving that, and the selected aircraft.
    const isSelected = p.icao24 === store.get("selectedId");
    if (!isSelected && !inDrawnArea(p) && !isKnown(p) && !traffic.overviewIndex.has(p.icao24)) return;
    // Latest arrival wins: a LiveFrame is pushed the moment its report is
    // persisted, so the newest one is the truth, and two frames of the same
    // dead-reckoned report share observedAt (#53 / #97).
    pendingWs.set(p.icao24, p);
    if (!wsFlushTimer) wsFlushTimer = setTimeout(flushLivePushes, WS_FLUSH_MS);
  }

  // Frames of aircraft the drawn set does not have yet, held while a changed
  // view fills in (FILL_SETTLE_MS) and released together.
  let firstArrivalAt = 0;
  function holdArrival(p: FlightPosition, at: number): void {
    if (traffic.arrivals.size === 0) firstArrivalAt = at;
    traffic.arrivals.set(p.icao24, { p, asOf: at });
    if (arrivalTimer) clearTimeout(arrivalTimer);
    arrivalTimer = setTimeout(releaseArrivals, Math.max(0, Math.min(at + FILL_QUIET_MS, firstArrivalAt + FILL_MAX_MS) - at));
  }
  // Held frames and their release timer belong to one view of one feed: the next
  // snapshot, a view change, or a feed teardown (reconnect) drops them, so a timer
  // never outlives the view or the connection that armed it.
  function clearArrivals(): void {
    traffic.arrivals.clear();
    if (arrivalTimer) clearTimeout(arrivalTimer);
    arrivalTimer = null;
    firstArrivalAt = 0;
  }
  function releaseArrivals(): void {
    arrivalTimer = null;
    if (traffic.arrivals.size === 0) return;
    let added = false;
    for (const { p, asOf } of traffic.arrivals.values()) {
      if (traffic.positions.has(p.icao24) || !inDrawnArea(p)) continue; // a snapshot has them, or the view moved on
      traffic.positions.set(p.icao24, { ...p, asOf });
      added = true;
    }
    traffic.arrivals.clear();
    if (added) renderAircraftLayer();
  }

  // The overview's aircraft (zoomed out) move with the feed too, on a copy:
  // the array is shared with the view cache. Returns the copy with this frame
  // applied, or null when the frame moves no drawn overview plane.
  function advanceOverview(p: FlightPosition, arrival: number, overviewNext: AsOfMarker[] | null): AsOfMarker[] | null {
    const overviewAt = traffic.overviewIndex.get(p.icao24);
    const drawnOverview = overviewAt !== undefined ? traffic.overviewPlanes[overviewAt] : undefined;
    if (drawnOverview === undefined || traffic.zoom >= CLUSTER_FETCH_MAX_ZOOM) return null;
    if (!frameAdvances(drawnOverview, p) || arrival <= drawnOverview.asOf) return null;
    const next = overviewNext ?? traffic.overviewPlanes.slice();
    next[overviewAt as number] = { ...p, asOf: arrival };
    return next;
  }

  // Applies one frame to the drawn set; true when it moved or added a plane.
  function applyFrame(p: FlightPosition, arrival: number, selectedId: string | null): boolean {
    const existing = traffic.positions.get(p.icao24);
    // Superseded by a /live reconcile already, or by a snapshot that already
    // carries a position from this same report: the frame is the raw report,
    // the snapshot its dead-reckoned display (see frameAdvances).
    if (existing && (existing.asOf >= arrival || !frameAdvances(existing, p))) return false;
    if (p.icao24 !== selectedId && !inDrawnArea(p) && !isKnown(p)) return false;
    if (!existing && p.icao24 !== selectedId && (arrival < traffic.fillUntil || traffic.arrivals.size > 0)) {
      // New to the drawn set while the view is still filling in: held, so the
      // fill is one update.
      holdArrival(p, arrival);
      return false;
    }
    traffic.positions.set(p.icao24, { ...p, asOf: arrival });
    return true;
  }

  function applySelectedUpdate(selectedUpdate: FlightPosition): void {
    // A LiveFrame carries marker fields only: keep the altitude, speed and
    // vertical rate the selected plane's own poll filled in.
    const prev = store.get("selectedPos");
    const update = Object.fromEntries(Object.entries(selectedUpdate).filter(([, v]) => v !== undefined));
    store.set("selectedPos", prev && prev.icao24 === selectedUpdate.icao24 ? { ...prev, ...update } : selectedUpdate);
    store.set("selectedPosFresh", true);
    appendTrail(selectedUpdate);
  }

  function flushLivePushes(): void {
    wsFlushTimer = null;
    if (pendingWs.size === 0) return;
    const arrival = Date.now();
    const selectedId = store.get("selectedId");
    let selectedUpdate: FlightPosition | null = null;
    let changed = false;
    let overviewNext: AsOfMarker[] | null = null;
    for (const p of pendingWs.values()) {
      const advanced = advanceOverview(p, arrival, overviewNext);
      if (advanced) {
        overviewNext = advanced;
        changed = true;
      }
      if (!applyFrame(p, arrival, selectedId)) continue;
      changed = true;
      if (p.icao24 === selectedId) selectedUpdate = p;
    }
    pendingWs.clear();
    if (overviewNext) traffic.overviewPlanes = overviewNext; // same ids and order, so overviewIndex still holds
    // Before the render, which draws the selected plane from the store.
    if (selectedUpdate) applySelectedUpdate(selectedUpdate);
    if (changed) renderAircraftLayer();
  }

  return { onLivePush, clearArrivals };
}
