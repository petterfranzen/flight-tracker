import { fetchGeo, fetchLiveClusters } from "../api/flightApi";
import { getMockPlaneCount } from "../api/mockFleet";
import { distanceM } from "./gatePlacement";
import { pickInitialView } from "./initialView";
import { DEFAULT_VIEW, type FlightMap, type LatLon } from "./map";
import { clampInitialZoom, loadSavedView } from "./savedView";

// Opening view (see applyOpeningView): how long boot waits for the world
// summary, and the grid it asks for (coarse: a few hundred cells at most).
const INITIAL_VIEW_TIMEOUT_MS = 1_500;
const INITIAL_SUMMARY_GRID_DEG = 5;

// The device's own rough position (see coarseFix): a cached or Wi-Fi/IP fix
// up to 10 minutes old is plenty, and one that moves a saved view must be
// further away than a short trip across town.
const FIX_MAX_AGE_MS = 10 * 60 * 1000;
const FIX_MOVE_M = 50_000;

/**
 * Opening view, before the first viewport report: where the user last
 * settled (a saved view, see map/savedView.ts), else the visitor's
 * approximate location, else the default centre. Only with no saved view
 * does it also move to where the traffic is, at a zoom that draws individual
 * aircraft (map/initialView.ts). The boot screen is still up meanwhile (it
 * waits on the first load). Split out of boot(); it only touches the map and
 * reads the map container's size.
 *
 * When the user has already allowed location, the device's own rough fix
 * (coarseFix) beats both guesses: it replaces the server's IP location, and
 * a saved view more than 50 km from it gives way to it (at the saved zoom).
 */
export function applyOpeningView(map: FlightMap, mapRoot: HTMLElement): Promise<void> {
  if (getMockPlaneCount() != null) return Promise.resolve(); // the ?mockPlanes dev tool frames its own view
  const saved = loadSavedView();
  if (!saved) return pickViewFromTraffic(map, mapRoot);
  // The user chose this place: open exactly there, lifting only a zoom that
  // would draw nothing but aggregated bubbles.
  const zoom = clampInitialZoom(saved.zoom);
  map.setView([saved.lat, saved.lon], zoom);
  const startCenter = map.getCenter();
  return coarseFix().then((fix) => {
    if (!fix || movedSince(map, startCenter, zoom)) return;
    if (distanceM(fix, saved) > FIX_MOVE_M) map.setView([fix.lat, fix.lon], zoom);
  });
}

/**
 * The device's rough position, or null, within INITIAL_VIEW_TIMEOUT_MS —
 * only when the user has already granted location: the opening view never
 * prompts. Low accuracy and a cached fix are fine (Wi-Fi/IP, no GPS warm-up).
 * The position stays in the browser, like the locate button's (ui/locate.ts):
 * it is never sent anywhere or stored. Anything unsupported, refused, failing
 * or slow gives null, and the opening view is what it was without it.
 */
export function coarseFix(): Promise<LatLon | null> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(null), INITIAL_VIEW_TIMEOUT_MS);
    const done = (fix: LatLon | null) => {
      clearTimeout(timer);
      resolve(fix);
    };
    try {
      if (!navigator.permissions?.query || !navigator.geolocation) return done(null);
      navigator.permissions.query({ name: "geolocation" }).then(
        (status) => {
          if (status.state !== "granted") return done(null);
          navigator.geolocation.getCurrentPosition(
            (p) => done({ lat: p.coords.latitude, lon: p.coords.longitude }),
            () => done(null),
            { enableHighAccuracy: false, maximumAge: FIX_MAX_AGE_MS, timeout: INITIAL_VIEW_TIMEOUT_MS },
          );
        },
        () => done(null),
      );
    } catch {
      done(null);
    }
  });
}

// Someone (the user, a test) already moved the map: leave it alone. (Not
// strict equality: re-measuring the container can nudge the centre by a
// fraction of a pixel.)
function movedSince(map: FlightMap, start: LatLon, startZoom: number): boolean {
  const c = map.getCenter();
  return map.getZoom() !== startZoom || Math.abs(c.lat - start.lat) > 0.01 || Math.abs(c.lon - start.lon) > 0.01;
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
  // The device's own fix, when location is already allowed, beats the
  // server's guess; it runs under the same budget.
  return Promise.all([summaryRequest, fetchGeo(controller.signal), coarseFix()])
    .then(([summary, serverGeo, fix]) => {
      if (movedSince(map, startCenter, startZoom)) return;
      const geo = fix ?? serverGeo;
      const center = geo ?? DEFAULT_VIEW;
      const view = summary ? pickInitialView(summary, center, { width: mapRoot.clientWidth, height: mapRoot.clientHeight }) : null;
      if (view) map.setView([view.lat, view.lon], view.zoom);
      // No traffic data to choose a zoom from: still open where the visitor is.
      else if (geo) map.setView([geo.lat, geo.lon], DEFAULT_VIEW.zoom);
    })
    .catch(() => {})
    .finally(() => clearTimeout(timer));
}
