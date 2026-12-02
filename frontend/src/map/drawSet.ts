import type { SelectedPosition } from "../types/flight";
import { inBounds, padBounds, type AsOfMarker } from "./asOf";
import { pickNonOverlapping, spacingKey, spacingLevel, type Candidate, type DeclutterMemory } from "./declutter";
import { hiddenLandedIds } from "./landed";
import type { Point } from "./map";
import { perf } from "./perf";
import { planeBoxSize } from "./planes";
import { findShadowedIds, isActiveTraffic, OVERLAP_MIN_ZOOM } from "./staleness";
import type { TrafficState } from "./traffic";

/**
 * Which planes are drawn: the render path's selection, split out of boot()'s
 * renderAircraftLayer with its comments. It touches neither the DOM nor the
 * plane layer; it reads the traffic state, projects through `project`, and
 * writes only the declutter memory (so a pan keeps what was drawn) and the
 * perf counters. renderAircraftLayer in main.ts draws what it returns.
 */
export interface DrawSetInput {
  traffic: TrafficState;
  selectedId: string | null;
  /** The selected plane where it is displayed (at its confirmed gate, if any). */
  selectedPos: SelectedPosition | null;
  /** Watched flights: always drawn, exempt from the marker cap and declutter. */
  watchedIds: Set<string>;
  /** Watched flights' own live positions, drawn even outside the viewport's data. */
  watchedLive: Map<string, AsOfMarker>;
  nowMs: number;
  /** The map's lat/lon -> screen pixel projection. */
  project: (lat: number, lon: number) => Point;
  /** The most planes drawn at once (MAX_DRAWN_MARKERS or its small-screen value). */
  maxDrawn: number;
  /** Which planes were drawn last time, so a pan keeps them (see pickNonOverlapping). */
  memory: DeclutterMemory;
  CLUSTER_FETCH_MAX_ZOOM: number;
  RENDER_MARGIN: number;
}

export interface DrawSet {
  drawn: AsOfMarker[];
  /** The declutter box and spacing key this pick used (the map.declutterSpacing test hook). */
  spacingBox: number;
  spacingKey: string;
}

export function pickDrawSet(input: DrawSetInput): DrawSet {
  const { traffic, selectedId, selectedPos, watchedIds, watchedLive, nowMs, project, maxDrawn, memory, CLUSTER_FETCH_MAX_ZOOM, RENDER_MARGIN } = input;
  // Only what's on screen (plus a margin, so a short drag doesn't reveal
  // empty edges before moveend re-renders). `positions` can hold a wider
  // area than the view — a cached parent view when zooming in.
  const view = traffic.bounds ? padBounds(traffic.bounds, RENDER_MARGIN) : null;
  const useOverview = usesOverview(traffic, CLUSTER_FETCH_MAX_ZOOM);
  const source = useOverview ? traffic.overviewPlanes : Array.from(traffic.positions.values());
  const all = withWatchedExtra(source, watchedLive, selectedId);
  const inView = all.filter((p) => p.icao24 !== selectedId && (!view || inBounds(view, p.latitude, p.longitude)));
  // An aircraft with a newer one on top of it is a ghost: not drawn at all
  // (see map/staleness.ts). Only where 20 m is visible. A watched plane is
  // never a ghost.
  // A plane that landed (or went quiet on the ground) and has not reported
  // since is dropped: it is drawn at its last report, which for one that
  // left coverage on the ground is the runway end, hours ago (see
  // map/landed.ts). A plane a provider put at a gate is kept (its gate is
  // known, and the gate display draws it there once selected), and a watched
  // plane is kept regardless.
  const shown = dropUnlessWatched(inView, hiddenLandedIds(inView, nowMs), watchedIds);
  const shadowStart = performance.now();
  const shadowed = traffic.zoom >= OVERLAP_MIN_ZOOM ? findShadowedIds(shown) : null;
  const candidates = dropUnlessWatched(shown, shadowed, watchedIds);
  perf.parts.shadowed += performance.now() - shadowStart;

  // Where two planes' icons would overlap, only the first discovered is
  // drawn; the selected one is always drawn and hides whatever is under it.
  const projectStart = performance.now();
  const points: Candidate[] = candidates.map((p) => {
    const pt = project(p.latitude, p.longitude);
    return { icao24: p.icao24, x: pt.x, y: pt.y, active: isActiveTraffic(p, nowMs) };
  });
  const fixed = selectedPos ? [project(selectedPos.latitude, selectedPos.longitude)] : [];
  perf.parts.project += performance.now() - projectStart;
  // Watched planes are placed like the selected one: nothing is drawn over
  // them, and they are kept whatever the spacing does.
  for (const p of candidates) if (watchedIds.has(p.icao24)) fixed.push(project(p.latitude, p.longitude));
  // The spacing belongs to the zoom level and the cap: a pan that keeps both
  // keeps it too, so the planes already drawn stay where they are and only
  // the newcomers are spaced further apart when the cap is passed. The box it
  // is measured in and the key it is stored under come from the same whole
  // level (spacingLevel), so a pinch inside one level leaves neither stale
  // against the other, and the source is part of the key so the 7.5-8.0
  // overview band does not hand its spacing to the live source above it.
  // The box and the key both come from the whole level (spacingLevel); the key
  // also names the source actually being picked.
  const spacingBox = planeBoxSize(spacingLevel(traffic.zoom));
  const spacingKeyFor = spacingKey(useOverview ? "overview" : "live", traffic.zoom, maxDrawn);
  const declutterStart = performance.now();
  const keep = pickNonOverlapping(points, fixed, spacingBox, maxDrawn, memory, spacingKeyFor);
  recordDeclutterTime(performance.now() - declutterStart);
  // A watched plane is always drawn: exempt from the marker cap and declutter.
  const filterStart = performance.now();
  const drawn = candidates.filter((p) => keep.has(p.icao24) || watchedIds.has(p.icao24));
  perf.parts.filter += performance.now() - filterStart;
  return { drawn, spacingBox, spacingKey: spacingKeyFor };
}

/**
 * Zoomed out the server's thinned-out overview is the source; zoomed in,
 * the viewport's /live snapshot. Each stands in for the other until its
 * own data arrives, so a zoom never blanks the map.
 */
function usesOverview(traffic: TrafficState, clusterFetchMaxZoom: number): boolean {
  if (traffic.overviewPlanes.length === 0) return false;
  return traffic.zoom < clusterFetchMaxZoom || traffic.positions.size === 0;
}

/**
 * Watched flights' own live positions (see pollWatched): a watched plane may
 * sit outside the current viewport's data, and it is drawn either way.
 */
function withWatchedExtra(source: AsOfMarker[], watchedLive: Map<string, AsOfMarker>, selectedId: string | null): AsOfMarker[] {
  const knownIds = new Set(source.map((p) => p.icao24));
  const watchedExtra = Array.from(watchedLive.values()).filter((p) => p.icao24 !== selectedId && !knownIds.has(p.icao24));
  return watchedExtra.length > 0 ? source.concat(watchedExtra) : source;
}

/** `planes` without those in `ids`, except watched ones (kept regardless). */
function dropUnlessWatched(planes: AsOfMarker[], ids: Set<string> | null, watchedIds: Set<string>): AsOfMarker[] {
  if (!ids || ids.size === 0) return planes;
  return planes.filter((p) => !ids.has(p.icao24) || watchedIds.has(p.icao24));
}

function recordDeclutterTime(ms: number): void {
  perf.parts.declutter += ms;
  perf.declutter.calls++;
  perf.declutter.totalMs += ms;
  perf.declutter.lastMs = ms;
  if (ms > perf.declutter.maxMs) perf.declutter.maxMs = ms;
}
