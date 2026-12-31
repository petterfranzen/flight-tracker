import type { LiveMarker } from "../types/flight";
import { observedAtMs } from "./reportOrder";

// The server keeps landed aircraft visible for 24 h, and silent airborne ones for 2 h, or up to 12 h
// while they should still be on their way (LiveVisibilityWindows, FlightStates.onMap),
// and a parked plane often stops reporting. So the map can show positions that
// are hours old, or a plane that has since left a stand under whatever parked
// there next. Two rules keep that from looking like live traffic:
//  - a report older than DIM_AFTER_MS is drawn dimmed (it may still be right:
//    a plane can sit at a gate for a day, it just isn't live);
//  - an aircraft with a newer one on top of it is not drawn at all.

// A report older than this means the aircraft has been silent (parked, or
// out of coverage) for that long.
export const DIM_AFTER_MS = 2 * 60 * 60 * 1000;

// Two aircraft cannot be this close: wingspans alone are 35-80 m and stands
// are laid out further apart than that. Of any group within this distance,
// only the newest report is real; the rest are ghosts.
export const OVERLAP_METERS = 20;

// Below this zoom 20 m is under a pixel, so the overlap isn't visible and
// the scan isn't worth running.
export const OVERLAP_MIN_ZOOM = 13;

const METERS_PER_DEGREE_LAT = 111_320;

/**
 * icao24s of aircraft that have a *newer* report within OVERLAP_METERS of
 * them. The newest of each group is never included.
 */
export function findShadowedIds(list: LiveMarker[]): Set<string> {
  const shadowed = new Set<string>();
  if (list.length < 2) return shadowed;

  const cellLat = OVERLAP_METERS / METERS_PER_DEGREE_LAT;
  // One longitude scale for the whole list: callers pass a single viewport at
  // zoom >= OVERLAP_MIN_ZOOM, whose latitude span is tiny.
  const cosLat = Math.max(0.01, Math.cos((list[0].latitude * Math.PI) / 180));
  const cellLon = cellLat / cosLat;

  const grid: ShadowGrid = { cells: new Map(), cellLat, cellLon, cosLat };

  // Newest first, so a marker only ever has to be compared with markers
  // already known to be newer than it.
  // `|| 0` keeps the order defined when a report has no parseable
  // `observedAt` (observedAtMs -> NaN): the two compare equal and the
  // stable sort leaves the input order, instead of leaning on a NaN.
  const byFreshness = [...list].sort(
    (a, b) => (observedAtMs(b.observedAt) - observedAtMs(a.observedAt)) || 0,
  );
  for (const m of byFreshness) {
    if (hasNewerNeighbour(grid, m)) shadowed.add(m.icao24);
    else addToGrid(grid, m);
  }
  return shadowed;
}

/** The newer markers seen so far, bucketed in cells of OVERLAP_METERS. */
interface ShadowGrid {
  cells: Map<string, LiveMarker[]>;
  cellLat: number;
  cellLon: number;
  /** One longitude scale for the whole list. */
  cosLat: number;
}

const cellKey = (r: number, c: number): string => `${r},${c}`;

function cellOf(grid: ShadowGrid, m: LiveMarker): { row: number; col: number } {
  return { row: Math.floor(m.latitude / grid.cellLat), col: Math.floor(m.longitude / grid.cellLon) };
}

function withinRange(a: LiveMarker, b: LiveMarker, cosLat: number): boolean {
  const dy = (a.latitude - b.latitude) * METERS_PER_DEGREE_LAT;
  const dx = (a.longitude - b.longitude) * METERS_PER_DEGREE_LAT * cosLat;
  return dx * dx + dy * dy < OVERLAP_METERS * OVERLAP_METERS;
}

/** Whether a marker already in the grid (so newer) is within OVERLAP_METERS of `m`. */
function hasNewerNeighbour(grid: ShadowGrid, m: LiveMarker): boolean {
  const { row, col } = cellOf(grid, m);
  for (let r = row - 1; r <= row + 1; r++) {
    for (let c = col - 1; c <= col + 1; c++) {
      const bucket = grid.cells.get(cellKey(r, c));
      if (bucket?.some((newer) => withinRange(m, newer, grid.cosLat))) return true;
    }
  }
  return false;
}

function addToGrid(grid: ShadowGrid, m: LiveMarker): void {
  const { row, col } = cellOf(grid, m);
  const k = cellKey(row, col);
  const bucket = grid.cells.get(k);
  if (bucket) bucket.push(m);
  else grid.cells.set(k, [m]);
}

/** icao24s whose last report is older than DIM_AFTER_MS. */
export function agedIds(list: LiveMarker[], nowMs: number): Set<string> {
  const aged = new Set<string>();
  for (const p of list) {
    if (nowMs - observedAtMs(p.observedAt) > DIM_AFTER_MS) aged.add(p.icao24);
  }
  return aged;
}

/**
 * "Active traffic": in the air and reported within DIM_AFTER_MS. The same
 * rule the server uses for what cluster bubbles count
 * (LiveVisibilityWindows.ACTIVE_TRAFFIC_WINDOW), so a bubble means flights in
 * progress. A marker without `onGround` is taken to be airborne.
 */
export function isActiveTraffic(p: LiveMarker, nowMs: number): boolean {
  return p.onGround !== true && nowMs - observedAtMs(p.observedAt) <= DIM_AFTER_MS;
}
