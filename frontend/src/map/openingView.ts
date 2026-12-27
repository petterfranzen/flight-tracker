import { fetchGeo, fetchLiveClusters, isUnknownLocation } from "../api/flightApi";
import { getMockPlaneCount } from "../api/mockFleet";
import { distanceM } from "./gatePlacement";
import { looksDeserted, pickInitialView } from "./initialView";
import { DEFAULT_VIEW, type FlightMap, type LatLon } from "./map";
import { hasAirportNear, loadAirports } from "./nearAirport";
import { clampInitialZoom, loadSavedView, noteDeviceFix } from "./savedView";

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
 * settled (a saved view, see map/savedView.ts), else around the visitor: the
 * device's own rough fix when location is already allowed, else the server's
 * IP location, else London (DEFAULT_VIEW). Never anywhere else. The zoom
 * there follows the traffic (map/initialView.ts). The boot screen is still up
 * meanwhile (it waits on the first load). Split out of boot(); it only touches
 * the map and reads the map container's size.
 *
 * A saved view gives way to a fix more than 50 km from it (at the saved zoom),
 * and, without a fix, is ignored when it has no airport near (nearAirport.ts)
 * or nothing to show (looksDeserted).
 */
export function applyOpeningView(map: FlightMap, mapRoot: HTMLElement): Promise<void> {
  if (getMockPlaneCount() != null) return Promise.resolve(); // the ?mockPlanes dev tool frames its own view
  const saved = loadSavedView();
  void loadAirports(); // never waited for
  // The user chose this place: open exactly there, lifting only a zoom that
  // would draw nothing but aggregated bubbles.
  if (saved) map.setView([saved.lat, saved.lon], clampInitialZoom(saved.zoom));
  const startCenter = map.getCenter();
  const startZoom = map.getZoom();
  const viewport = () => ({ width: mapRoot.clientWidth, height: mapRoot.clientHeight });

  // All three at once, under one budget, so none holds the boot screen longer
  // than INITIAL_VIEW_TIMEOUT_MS.
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), INITIAL_VIEW_TIMEOUT_MS);
  const summaryRequest = fetchLiveClusters({ latMin: -90, latMax: 90, lonMin: -180, lonMax: 180 }, INITIAL_SUMMARY_GRID_DEG, controller.signal).catch(() => null);
  const geoRequest = fetchGeo(controller.signal);
  const fixRequest = coarseFix();

  const choose = async (): Promise<void> => {
    const fix = await fixRequest;
    if (movedSince(map, startCenter, startZoom)) return;
    if (saved) {
      if (fix) {
        if (distanceM(fix, saved) > FIX_MOVE_M) map.setView([fix.lat, fix.lon], startZoom);
        return;
      }
      const summary = await summaryRequest;
      const deserted = summary !== null && looksDeserted(summary, saved, viewport());
      if (!deserted && hasAirportNear(saved.lat, saved.lon)) return;
    }
    const [summary, serverGeo] = await Promise.all([summaryRequest, geoRequest]);
    if (movedSince(map, startCenter, startZoom)) return;
    const center = fix ?? serverGeo ?? DEFAULT_VIEW;
    // No traffic data to choose a zoom from: still open where the visitor is.
    const view = summary ? pickInitialView(summary, center, viewport()) : { ...center, zoom: DEFAULT_VIEW.zoom };
    map.setView([view.lat, view.lon], view.zoom);
  };
  return choose()
    .catch(() => {})
    .finally(() => {
      clearTimeout(timer);
      controller.abort(); // whatever a good saved view did not need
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
            (p) => {
              const { latitude: lat, longitude: lon } = p.coords;
              if (isUnknownLocation(lat, lon)) return done(null);
              // Here, not where it is used: a fix too late for the opening view
              // must still keep the view around it from being saved.
              noteDeviceFix({ lat, lon });
              done({ lat, lon });
            },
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
