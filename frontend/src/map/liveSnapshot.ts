import type { LiveMarker, SelectedPosition } from "../types/flight";
import { newerOf, type AsOfMarker } from "./asOf";

// Pure pieces of applying a live (/live) snapshot, split out of
// map/viewportData.ts so they can be tested without the map.

/**
 * Whether a snapshot opens the fill window (holds arrivals back for a moment).
 * Only a view change that lands a real set does: the opening view (no
 * snapshot seen yet), and an empty or sparse snapshot, never hold anything back.
 */
export function opensFillWindow(snapshotSeen: boolean, viewChanged: boolean, count: number, minSnapshot: number): boolean {
  return snapshotSeen && viewChanged && count >= minSnapshot;
}

/**
 * Replaces `positions` (in place) with the snapshot: each plane is the newer of
 * what was drawn and what the snapshot says (see newerOf). `keep` — the selected
 * aircraft — stays even if it just left the snapshot; its own priority poll
 * keeps it current.
 */
export function replaceWithSnapshot(positions: Map<string, AsOfMarker>, list: AsOfMarker[], keep: AsOfMarker | undefined): void {
  const previous = new Map(positions);
  positions.clear();
  for (const p of list) positions.set(p.icao24, newerOf(previous.get(p.icao24), p));
  if (keep && !positions.has(keep.icao24)) positions.set(keep.icao24, keep);
}

/**
 * The selected plane's position after a snapshot: the snapshot's marker fields
 * over what was known, or — with nothing known yet — the marker with the
 * fields only the selected plane's own poll fills left empty.
 */
export function selectedPosFrom(prev: SelectedPosition | null, current: LiveMarker): SelectedPosition {
  return prev ? { ...prev, ...current } : { ...current, altitudeM: null, velocityMs: null, verticalRateMs: null };
}
