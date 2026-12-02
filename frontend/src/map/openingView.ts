import { fetchGeo, fetchLiveClusters } from "../api/flightApi";
import { getMockPlaneCount } from "../api/mockFleet";
import { pickInitialView } from "./initialView";
import { DEFAULT_VIEW, type FlightMap } from "./map";
import { clampInitialZoom, loadSavedView } from "./savedView";

// Opening view (see applyOpeningView): how long boot waits for the world
// summary, and the grid it asks for (coarse: a few hundred cells at most).
const INITIAL_VIEW_TIMEOUT_MS = 1_500;
const INITIAL_SUMMARY_GRID_DEG = 5;

/**
 * Opening view, before the first viewport report: where the user last
 * settled (a saved view, see map/savedView.ts), else the visitor's
 * approximate location, else the default centre. Only with no saved view
 * does it also move to where the traffic is, at a zoom that draws individual
 * aircraft (map/initialView.ts). The boot screen is still up meanwhile (it
 * waits on the first load). Split out of boot(); it only touches the map and
 * reads the map container's size.
 */
export function applyOpeningView(map: FlightMap, mapRoot: HTMLElement): Promise<void> {
  if (getMockPlaneCount() != null) return Promise.resolve(); // the ?mockPlanes dev tool frames its own view
  const saved = loadSavedView();
  if (!saved) return pickViewFromTraffic(map, mapRoot);
  // The user chose this place: open exactly there, lifting only a zoom that
  // would draw nothing but aggregated bubbles.
  map.setView([saved.lat, saved.lon], clampInitialZoom(saved.zoom));
  return Promise.resolve();
}

// No saved view: move the map to where the traffic is, at a zoom that draws
// individual aircraft. One coarse world summary, at most
// INITIAL_VIEW_TIMEOUT_MS; anything going wrong keeps the default view.
function pickViewFromTraffic(map: FlightMap, mapRoot: HTMLElement): Promise<void> {
  const startCenter = map.getCenter();
  const startZoom = map.getZoom();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), INITIAL_VIEW_TIMEOUT_MS);
  // The visitor's approximate location (when the server has one) replaces
  // the fixed default centre; fetched alongside the summary, under the same
  // timeout, so it never holds the boot screen longer than the summary does.
  const summaryRequest = fetchLiveClusters({ latMin: -90, latMax: 90, lonMin: -180, lonMax: 180 }, INITIAL_SUMMARY_GRID_DEG, controller.signal).catch(() => null);
  return Promise.all([summaryRequest, fetchGeo(controller.signal)])
    .then(([summary, geo]) => {
      // Someone (the user, a test) already moved the map: leave it alone.
      // (Not strict equality: re-measuring the container can nudge the centre by a fraction of a pixel.)
      const c = map.getCenter();
      if (map.getZoom() !== startZoom || Math.abs(c.lat - startCenter.lat) > 0.01 || Math.abs(c.lon - startCenter.lon) > 0.01) return;
      const center = geo ?? DEFAULT_VIEW;
      const view = summary ? pickInitialView(summary, center, { width: mapRoot.clientWidth, height: mapRoot.clientHeight }) : null;
      if (view) map.setView([view.lat, view.lon], view.zoom);
      // No traffic data to choose a zoom from: still open where the visitor is.
      else if (geo) map.setView([geo.lat, geo.lon], DEFAULT_VIEW.zoom);
    })
    .catch(() => {})
    .finally(() => clearTimeout(timer));
}
