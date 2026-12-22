import type { ClusterPoint } from "../types/flight";

// Where the map opens. A wide opening view (zoom 6 and out) shows nothing but
// aggregated bubbles, which reads as broken. Instead open at a zoom where
// individual aircraft are drawn (>= CLUSTER_FETCH_MAX_ZOOM in main.ts), around
// the visitor, zoomed out far enough to hold some traffic. The decision
// is made once, at boot, from one coarse world summary (the server's cluster
// endpoint at a large grid) and is pure so it can be unit-tested.

/** Fewer than this many planes in the opening window looks empty. */
export const INITIAL_MIN_PLANES = 25;
/** More than this at INITIAL_ZOOM and the window is crowded: open one level closer. */
export const INITIAL_MAX_PLANES = 300;
export const INITIAL_ZOOM = 8;
export const INITIAL_ZOOM_DENSE = 9;
/**
 * Zooms tried, in order, around the default centre before leaving the area:
 * a phone's small window (or a quiet night) can hold too few planes at zoom 8
 * and still plenty one or two levels out (the zoomed-out map draws the most
 * active aircraft individually, so these are not bubbles-only views).
 */
export const LOCAL_ZOOMS = [INITIAL_ZOOM, 7, 6];
/** Below this many planes even at the widest local zoom, the area is empty. */
export const LOCAL_EMPTY_BELOW = 10;
/** A world summary with at least this many planes is complete enough to call an area empty (not so just after a server restart). */
export const SUMMARY_COMPLETE_MIN = 2000;

export interface LatLon {
  lat: number;
  lon: number;
}

export interface InitialView extends LatLon {
  zoom: number;
  /** Planes the summary puts inside the chosen window. */
  planes: number;
}

/** Planes the summary places inside a `viewport`-sized window centred on `center` at `zoom`. */
export function planesInWindow(clusters: ClusterPoint[], center: LatLon, zoom: number, viewport: { width: number; height: number }): number {
  // Web Mercator, 256px tiles: degrees of longitude per pixel, and latitude
  // degrees shrink with cos(lat). Same approximation the rest of the map uses.
  const degLonPerPx = 360 / (256 * Math.pow(2, zoom));
  const halfLon = (viewport.width / 2) * degLonPerPx;
  const halfLat = (viewport.height / 2) * degLonPerPx * Math.cos((center.lat * Math.PI) / 180);
  let n = 0;
  for (const c of clusters) {
    if (Math.abs(c.lat - center.lat) <= halfLat && Math.abs(c.lon - center.lon) <= halfLon) n += c.count;
  }
  return n;
}

function zoomFor(planes: number): number {
  return planes > INITIAL_MAX_PLANES ? INITIAL_ZOOM_DENSE : INITIAL_ZOOM;
}

/**
 * The opening view around `center`: the first of LOCAL_ZOOMS that has enough
 * planes (one level closer if crowded at zoom 8), else the widest of them. It
 * never leaves the area, however quiet: a jump elsewhere could open over the
 * ocean for a visitor who is nowhere near it.
 */
export function pickInitialView(clusters: ClusterPoint[], center: LatLon, viewport: { width: number; height: number }): InitialView {
  let zoom = INITIAL_ZOOM;
  let planes = 0;
  for (zoom of LOCAL_ZOOMS) {
    planes = planesInWindow(clusters, center, zoom, viewport);
    if (planes >= INITIAL_MIN_PLANES) return { ...center, zoom: zoom === INITIAL_ZOOM ? zoomFor(planes) : zoom, planes };
  }
  return { ...center, zoom, planes };
}

/**
 * Whether `center` has nothing to show in a world summary that is otherwise
 * complete: a remembered view like that (the open ocean) is not worth
 * reopening. A thin summary (a server just restarted) says nothing.
 */
export function looksDeserted(clusters: ClusterPoint[], center: LatLon, viewport: { width: number; height: number }): boolean {
  const total = clusters.reduce((n, c) => n + c.count, 0);
  return total >= SUMMARY_COMPLETE_MIN && planesInWindow(clusters, center, LOCAL_ZOOMS[LOCAL_ZOOMS.length - 1], viewport) < LOCAL_EMPTY_BELOW;
}
