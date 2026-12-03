import type { AppStore } from "../state/appState";
import type { LiveMarker } from "../types/flight";
import { fetchHistory } from "../api/flightApi";
import type { RouteLayerHandle, RoutePoint } from "../map/route";
import { lastContinuousRun, TRAIL_FALLBACK_WINDOW_MS } from "../map/trailWindow";
import { trailPointsFor, type GateDisplay } from "../map/gatePlacement";
import { newerReport, notOlderReport } from "../map/reportOrder";

/**
 * The selected aircraft's trail: its real reports, its leg start and the
 * history fetch that seeds it, split out of boot() with their comments.
 *
 * Inert at construction: nothing reads the store or touches the layer until a
 * method is called. The store, the route layer and the gate display arrive
 * through `deps`, so this module keeps no import of main.ts or of the other
 * selection modules. The selection sequence counter stays in
 * ./lifecycle.ts: the history fetch only asks `isCurrent()`.
 */
export interface TrailDeps {
  store: AppStore;
  routeLayer: RouteLayerHandle;
  /** The gate display for the current selection: it moves the point the trail ends at. */
  currentGateDisplay: () => GateDisplay | null;
}

export interface Trail {
  /** Redraw the trail from the reports so far, ending at the marker. */
  draw: () => void;
  /** A report for the selected plane: a newer one joins the trail; any moves its tip. */
  append: (p: LiveMarker) => void;
  /** Whether the trail has a real report yet. */
  hasReports: () => boolean;
  /** A new selection: forget the previous trail and leg start. */
  reset: () => void;
  /** The dossier's leg start arrived: trim what was drawn before it. */
  onLegStart: (start: string | null) => void;
  /** Fetch this selection's leg (or the fallback window) and start drawing. */
  loadLeg: (selectedId: string, start: string | null, isCurrent: () => boolean) => void;
}

export function createTrail(deps: TrailDeps): Trail {
  const { store, routeLayer, currentGateDisplay } = deps;

  let route: RoutePoint[] = [];
  let lastRouteObservedAt: string | null = null;
  let routePoints: { lat: number; lon: number; observedAt: string }[] = [];
  let legStartAt: string | null = null;
  // Whether this selection's own history has landed: until it has, there is no
  // trail to draw — no tip-only stub, and no untrimmed 6 h track.
  let trailReady = false;

  // ---- route ----
  // The trail is the real reports (routePoints) and ends at the marker
  // (selectedPos), so the two can never disagree. The server dead-reckons a
  // position forward from the last real report and sends it with that
  // report's own observedAt, so a point with an unchanged observedAt is an
  // estimate, not a new fix: it only moves the end of the trail. Baking each
  // one into the trail (as this used to) made it run past the real track
  // whenever only polls were arriving (zoomed out, no live pushes), then
  // zigzag back when the next real report landed. Likewise reports newer
  // than the marker's position (a history fetched after the plane was
  // selected from an older list) wait until the marker gets there: drawn
  // straight away, they ran the trail ahead of the plane.
  function drawRoute(): void {
    // Nothing of a fresh selection is drawn before its own history lands
    // (onSelectedIdChanged): a lone dead-reckoned tip then, or even a moment
    // of the untrimmed 6 h track, is a trail that corrects itself in front of
    // the user — the ghost trail this selection is meant to prevent.
    if (!trailReady) {
      route = [];
      routeLayer.update(route);
      return;
    }
    const pos = store.get("selectedPos");
    const tip = pos && pos.icao24 === store.get("selectedId") ? pos : null;
    // With each report's time, so the trail layer can break the line across a
    // real gap in the feed (map/route.ts), instead of dashing the whole path.
    route = trailPointsFor(routePoints, tip, currentGateDisplay(), Date.now()).map(
      (p): RoutePoint => ({ lat: p.lat, lon: p.lon, observedAtMs: Date.parse(p.observedAt) }),
    );
    routeLayer.update(route);
  }

  function appendRoutePoint(p: LiveMarker): void {
    // The trail starts with this selection's own history: appended to an empty
    // route first, a live report drew a single-point trail that then jumped
    // when the real track arrived.
    if (!trailReady) return;
    if (lastRouteObservedAt == null || newerReport(p.observedAt, lastRouteObservedAt)) {
      // A new real report: it joins the trail.
      lastRouteObservedAt = p.observedAt;
      const last = routePoints[routePoints.length - 1];
      if (!(last && last.lat === p.latitude && last.lon === p.longitude)) {
        routePoints = [...routePoints, { lat: p.latitude, lon: p.longitude, observedAt: p.observedAt }];
      }
    }
    drawRoute();
  }

  function reset(): void {
    route = [];
    lastRouteObservedAt = null;
    routePoints = [];
    legStartAt = null;
    trailReady = false;
    routeLayer.update(route);
  }

  function onLegStart(start: string | null): void {
    // A dossier slower than the leg-start wait (onSelectedIdChanged) still trims what was drawn.
    if (start && start !== legStartAt) {
      legStartAt = start;
      const trimmed = routePoints.filter((pt) => notOlderReport(pt.observedAt, start));
      if (trimmed.length !== routePoints.length) {
        routePoints = trimmed;
        drawRoute();
      }
    }
  }

  function loadLeg(selectedId: string, start: string | null, isCurrent: () => boolean): void {
    legStartAt = start ?? legStartAt;
    // With a leg start, ask for that leg alone: a smaller payload than 6 h,
    // and nothing left to trim. Without one — the dossier failed, or was too
    // slow to wait on — a short window instead of 6 h, and of that only the
    // last continuous run of reports.
    const to = new Date().toISOString();
    const from = start ?? new Date(Date.now() - TRAIL_FALLBACK_WINDOW_MS).toISOString();
    fetchHistory(selectedId, from, to)
      .then((track) => {
        if (!isCurrent()) return; // superseded by a newer selection
        const points = start ? track.filter((p) => notOlderReport(p.observedAt, start)) : lastContinuousRun(track);
        if (points.length > 0) lastRouteObservedAt = points[points.length - 1].observedAt;
        routePoints = points.map((p) => ({ lat: p.latitude, lon: p.longitude, observedAt: p.observedAt }));
        trailReady = true; // from here the trail is this selection's own leg
        drawRoute();
        const currentSelectedPos = store.get("selectedPos");
        if (currentSelectedPos) appendRoutePoint(currentSelectedPos);
      })
      .catch(() => {
        if (!isCurrent()) return;
        // No history: an empty trail, which the live reports (the priority
        // poll, the push feed) then build from here — never a 6 h guess.
        trailReady = true;
        drawRoute();
      });
  }

  return {
    draw: drawRoute,
    append: appendRoutePoint,
    hasReports: () => lastRouteObservedAt != null,
    reset,
    onLegStart,
    loadLeg,
  };
}
