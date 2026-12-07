import type { MapHit } from "./map";

// No MapLibre here: planes.ts uses this, and specs load planes.ts in Node.

/** Whether `hit` beats `best`: a lower priority outright, else nearer within the same priority. */
export function beats(hit: MapHit, best: MapHit | null): boolean {
  if (!best || hit.priority < best.priority) return true;
  return hit.priority === best.priority && hit.distance < best.distance;
}
