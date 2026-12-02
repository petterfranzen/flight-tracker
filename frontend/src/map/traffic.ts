import type { Bounds, FlightPosition } from "../types/flight";
import type { AsOfMarker } from "./asOf";

/**
 * The traffic boot() draws and feeds: what the map shows, the view it shows
 * it for, and the fill window that holds new arrivals after a view change.
 * One plain object, so the render path, the live pushes and the viewport data
 * can share it once they leave boot(). Nothing here runs on its own.
 */
export interface TrafficState {
  /**
   * Only ever holds the aircraft in the current individual-marker viewport
   * (zoom >= CLUSTER_FETCH_MAX_ZOOM) plus the selected one — never "every
   * aircraft we've heard about". Mutated in place: copying it per update
   * was O(n) per WebSocket frame.
   */
  positions: Map<string, AsOfMarker>;
  /** Zoomed out: the thinned-out set of active aircraft the server sent (see fetchLiveOverview). */
  overviewPlanes: AsOfMarker[];
  /** icao24 -> index in overviewPlanes. */
  overviewIndex: Map<string, number>;
  bounds: Bounds | null;
  zoom: number;
  /**
   * Which source the map is drawing from right now. A cached view from the
   * other side is not this frame: drawing it would swap the whole set before
   * the response for the new zoom arrives.
   */
  drawnSource: "overview" | "live" | null;
  /**
   * Frames of aircraft the drawn set does not have yet, held while a changed
   * view fills in (FILL_SETTLE_MS) and released together (see flushLivePushes).
   */
  arrivals: Map<string, { p: FlightPosition; asOf: number }>;
  fillUntil: number;
  /** A view change whose snapshot has not landed yet. */
  viewChanged: boolean;
  /** The opening view is never held. */
  liveSnapshotSeen: boolean;
}

export function createTrafficState(): TrafficState {
  return {
    positions: new Map(),
    overviewPlanes: [],
    overviewIndex: new Map(),
    bounds: null,
    zoom: 6,
    drawnSource: null,
    arrivals: new Map(),
    fillUntil: 0,
    viewChanged: false,
    liveSnapshotSeen: false,
  };
}

/** Replaces the overview set and rebuilds its index. */
export function setOverviewPlanes(traffic: TrafficState, list: AsOfMarker[]): void {
  traffic.overviewPlanes = list;
  traffic.overviewIndex.clear();
  list.forEach((p, i) => traffic.overviewIndex.set(p.icao24, i));
}
