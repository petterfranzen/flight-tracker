import type { AppStore } from "../state/appState";
import type { Bounds, LiveMarker } from "../types/flight";
import { fetchLiveOverview, fetchLivePositions } from "../api/flightApi";
import { inBounds, newerOf, padBounds, stamp, type AsOfMarker, type AsOfOverview } from "./asOf";
import { keepCellWinners } from "./cellWinners";
import { declutterCellDeg } from "./declutter";
import { holdOverviewFrame, newOverviewHold } from "./overviewHold";
import { planeBoxSize } from "./planes";
import { setOverviewPlanes, type TrafficState } from "./traffic";
import { snapBounds, ViewCache, type CachedView } from "./viewCache";

/**
 * The viewport data: the view caches, the one viewport request, the
 * neighbour-level prefetch and the viewport-change cascade that drives them,
 * split out of boot() with their comments.
 *
 * Inert at construction: nothing is fetched or timed until the first
 * `handleViewportChange` (the map's moveend, or the opening view). The store,
 * the traffic state and the constants arrive through `deps`; the aircraft
 * render, the held arrivals, the trail, the fetch cycle's debounce and the
 * map through arrow callbacks, so this module keeps no import of main.ts or
 * of the other split-out modules.
 */
export interface ViewportDataDeps {
  store: AppStore;
  traffic: TrafficState;
  renderAircraftLayer: () => void;
  /** Drops the live feed's held frames and their timer (src/livePushes.ts). */
  clearArrivals: () => void;
  /** A snapshot carries the selected plane: extends the trail. */
  appendTrail: (p: LiveMarker) => void;
  /** The fetch cycle's viewport debounce (src/fetchCycle.ts). */
  scheduleViewportFetch: (immediate: boolean) => void;
  cancelViewportFetch: () => void;
  /** The map's minimum (app) zoom and the bounds it would show at another zoom. */
  getMinZoom: () => number;
  boundsAt: (zoom: number) => Bounds;
  CLUSTER_FETCH_MAX_ZOOM: number;
  RENDER_MARGIN: number;
  VIEW_CACHE_FRESH_MS: number;
  LIVE_CACHE_FRESH_MS: number;
  VIEW_CACHE_MAX_AGE_MS: number;
  VIEW_CACHE_MAX_ENTRIES: number;
  PREFETCH_DELAY_MS: number;
  FILL_SETTLE_MS: number;
  FILL_MIN_SNAPSHOT: number;
}

export interface ViewportData {
  /** The map's moveend (and the opening view's first report): the new view. */
  handleViewportChange: (nextBounds: Bounds, nextZoom: number, immediate?: boolean) => void;
  /** The one place viewport data is requested (the fetch cycle's debounce and overview cadence). */
  fetchViewport: () => void;
  /** True while a viewport request is in flight (its response has not landed). */
  viewportInFlight: () => boolean;
}

export function createViewportData(deps: ViewportDataDeps): ViewportData {
  const {
    store,
    traffic,
    renderAircraftLayer,
    clearArrivals,
    appendTrail,
    scheduleViewportFetch,
    cancelViewportFetch,
    getMinZoom,
    boundsAt,
    CLUSTER_FETCH_MAX_ZOOM,
    RENDER_MARGIN,
    VIEW_CACHE_FRESH_MS,
    LIVE_CACHE_FRESH_MS,
    VIEW_CACHE_MAX_AGE_MS,
    VIEW_CACHE_MAX_ENTRIES,
    PREFETCH_DELAY_MS,
    FILL_SETTLE_MS,
    FILL_MIN_SNAPSHOT,
  } = deps;

  // The map zooms fractionally; overview requests and their cache entries are
  // per whole level, the nearest one that still uses the overview.
  function overviewZoom(zoom: number): number {
    return Math.min(Math.round(zoom), CLUSTER_FETCH_MAX_ZOOM - 1);
  }

  let viewportAbort: AbortController | null = null;

  // Per zoom for the overview (its cell size depends on it); for individual aircraft
  // any z>=CLUSTER_FETCH_MAX_ZOOM entry whose bbox covers the view will do,
  // so zooming in is served entirely from the parent view's data.
  const clusterCache = new ViewCache<AsOfOverview>(VIEW_CACHE_MAX_ENTRIES, VIEW_CACHE_MAX_AGE_MS);
  const liveCache = new ViewCache<AsOfMarker[]>(VIEW_CACHE_MAX_ENTRIES, VIEW_CACHE_MAX_AGE_MS);
  let lastAppliedView: CachedView<unknown> | null = null;
  // The overview's frame is held across refreshes and across the zoom-8
  // threshold, so a plane that lands or drops out of the cell thinning stays
  // on screen (see map/overviewHold.ts).
  const overviewHold = newOverviewHold<AsOfMarker>();
  function sourceAt(): "overview" | "live" {
    return traffic.zoom < CLUSTER_FETCH_MAX_ZOOM ? "overview" : "live";
  }

  // ---- fetch lifecycle ----
  function applyLiveSnapshot(list: AsOfMarker[]): void {
    // The snapshot is the whole truth for this view: frames held for it are
    // superseded. It opens the fill window only for a view change that lands a
    // real set; the opening view, and an empty or sparse snapshot, never hold
    // anything back.
    clearArrivals();
    traffic.fillUntil = traffic.liveSnapshotSeen && traffic.viewChanged && list.length >= FILL_MIN_SNAPSHOT ? Date.now() + FILL_SETTLE_MS : 0;
    traffic.liveSnapshotSeen = true;
    traffic.viewChanged = false;
    if (traffic.overviewPlanes.length > 0) setOverviewPlanes(traffic, []); // the snapshot is the source from here on
    traffic.drawnSource = "live";
    const selectedId = store.get("selectedId");
    const selectedKept = selectedId ? traffic.positions.get(selectedId) : undefined;
    const previous = new Map(traffic.positions);
    traffic.positions.clear();
    for (const p of list) {
      const existing = previous.get(p.icao24);
      traffic.positions.set(p.icao24, newerOf(existing, p));
    }
    // The selected aircraft stays even if it just left the viewport — its
    // own priority poll keeps it current.
    if (selectedKept && !traffic.positions.has(selectedKept.icao24)) traffic.positions.set(selectedKept.icao24, selectedKept);
    renderAircraftLayer();
    const current = selectedId ? traffic.positions.get(selectedId) : null;
    if (current) {
      const prev = store.get("selectedPos");
      store.set("selectedPos", prev ? { ...prev, ...current } : { ...current, altitudeM: null, velocityMs: null, verticalRateMs: null });
      appendTrail(current);
    }
  }

  function findCachedView(now: number): CachedView<AsOfOverview> | CachedView<AsOfMarker[]> | null {
    if (!traffic.bounds) return null;
    return traffic.zoom < CLUSTER_FETCH_MAX_ZOOM
      ? clusterCache.find(traffic.bounds, (z) => z === overviewZoom(traffic.zoom), now)
      : liveCache.find(traffic.bounds, (z) => z >= CLUSTER_FETCH_MAX_ZOOM, now);
  }

  // The overview replaces the zoomed-in snapshot: its aircraft are what is
  // drawn now, so the snapshot's are dropped (the selected one is kept). What
  // the response does not return but the map was drawing is held instead of
  // vanishing (see map/overviewHold.ts), which is also what keeps the frame
  // whole when the map crosses back down from CLUSTER_FETCH_MAX_ZOOM.
  function applyOverview(planes: AsOfMarker[]): void {
    const selectedId = store.get("selectedId");
    const drawn = traffic.overviewPlanes.concat(Array.from(traffic.positions.values()).filter((p) => p.icao24 !== selectedId));
    const view = traffic.bounds ? padBounds(traffic.bounds, RENDER_MARGIN) : null;
    setOverviewPlanes(traffic, holdOverviewFrame(overviewHold, planes, drawn, (p) => !view || inBounds(view, p.latitude, p.longitude), Date.now()));
    for (const id of Array.from(traffic.positions.keys())) if (id !== selectedId) traffic.positions.delete(id);
    traffic.drawnSource = "overview";
    renderAircraftLayer();
  }

  /** Draws the best cached data for the current view, if any and not already on screen. */
  function applyCachedView(now: number): CachedView<AsOfOverview> | CachedView<AsOfMarker[]> | null {
    const hit = findCachedView(now);
    if (!hit || hit === lastAppliedView) return hit;
    // A cached view of the *other* source, right after the map crossed the
    // threshold: it is a full frame of stale planes in place of the one on
    // screen, which the response then has to replace again. Hold what is
    // drawn until that response lands (fetchViewport below asks for it).
    if (traffic.drawnSource && traffic.drawnSource !== sourceAt()) return null;
    lastAppliedView = hit;
    if (traffic.zoom < CLUSTER_FETCH_MAX_ZOOM) {
      applyOverview((hit.data as AsOfOverview).planes);
    } else {
      applyLiveSnapshot(hit.data as AsOfMarker[]);
    }
    return hit;
  }

  /**
   * The one place viewport data is requested. Below CLUSTER_FETCH_MAX_ZOOM
   * that's the thinned-out overview only — never /live, whose size grows with
   * the whole tracked fleet; at or above it, /live for exactly the current
   * viewport (deliberately unpadded: its bbox is what the OpenSky hot poll
   * covers, and a bigger area costs more credits). Cached views are drawn
   * first (see ViewCache) and a fresh one skips the request entirely. One
   * request at a time: a newer viewport aborts the one in flight, and a
   * poll tick that finds one in flight skips (see fetchFreshData), so
   * requests never overlap or land out of order.
   */
  function fetchViewport(): void {
    cancelViewportFetch();
    if (!traffic.bounds) return;
    const now = Date.now();
    const hit = applyCachedView(now);
    const freshFor = traffic.zoom < CLUSTER_FETCH_MAX_ZOOM ? VIEW_CACHE_FRESH_MS : LIVE_CACHE_FRESH_MS;
    if (hit && now - hit.fetchedAt < freshFor) {
      store.set("firstLoadDone", true);
      prefetchNeighbourOverviews();
      return;
    }
    viewportAbort?.abort();
    const controller = new AbortController();
    viewportAbort = controller;
    const requestZoom = traffic.zoom < CLUSTER_FETCH_MAX_ZOOM ? overviewZoom(traffic.zoom) : Math.round(traffic.zoom);
    const done = (): void => {
      if (viewportAbort === controller) viewportAbort = null;
      store.set("firstLoadDone", true);
    };
    if (traffic.zoom < CLUSTER_FETCH_MAX_ZOOM) {
      const grid = declutterCellDeg(requestZoom, planeBoxSize(requestZoom));
      const requestBounds = snapBounds(traffic.bounds, grid * 2);
      // The frame drawn for this zoom and bbox last time (see ViewCache): its
      // cells keep their winners until they are no longer live and in-cell.
      const previous = clusterCache.find(requestBounds, (z) => z === requestZoom, now)?.data.planes ?? [];
      fetchLiveOverview(requestBounds, grid, controller.signal)
        .then((overview) => {
          const fetchedAt = Date.now();
          // Only the response's planes are stamped with this fetch time: a cell
          // winner kept from `previous` stays where it was drawn, with the older
          // as-of it was drawn at.
          const planes: AsOfMarker[] = keepCellWinners(previous, stamp(overview.planes, fetchedAt), grid, fetchedAt);
          const entry = { zoom: requestZoom, bbox: requestBounds, data: { ...overview, planes }, fetchedAt };
          clusterCache.put(entry);
          if (controller.signal.aborted || traffic.zoom >= CLUSTER_FETCH_MAX_ZOOM || overviewZoom(traffic.zoom) !== requestZoom) return;
          lastAppliedView = entry;
          applyOverview(planes);
          prefetchNeighbourOverviews();
        })
        .catch(() => {})
        .finally(done);
      return;
    }
    const requestBounds = traffic.bounds;
    fetchLivePositions(requestBounds, controller.signal)
      .then((list) => {
        const fetchedAt = Date.now();
        const entry = { zoom: requestZoom, bbox: requestBounds, data: stamp(list, fetchedAt), fetchedAt };
        liveCache.put(entry);
        if (controller.signal.aborted || traffic.zoom < CLUSTER_FETCH_MAX_ZOOM) return;
        lastAppliedView = entry;
        applyLiveSnapshot(entry.data);
        prefetchNeighbourOverviews();
      })
      .catch(() => {})
      .finally(done);
  }

  // Fetches the zoomed-out overview for the zoom level either side of the one
  // on screen (when that level uses the overview), so a zoom step finds it
  // cached and draws at once. Quiet: it never touches what is on screen, is
  // dropped the moment the viewport changes, and skips a level that is cached.
  let prefetchTimer: ReturnType<typeof setTimeout> | null = null;
  let prefetchAbort: AbortController | null = null;
  function cancelPrefetch(): void {
    if (prefetchTimer) clearTimeout(prefetchTimer);
    prefetchTimer = null;
    prefetchAbort?.abort();
    prefetchAbort = null;
  }
  function prefetchNeighbourOverviews(): void {
    cancelPrefetch();
    prefetchTimer = setTimeout(() => {
      prefetchTimer = null;
      if (!traffic.bounds || document.hidden) return;
      const controller = new AbortController();
      prefetchAbort = controller;
      for (const dz of [-1, 1]) {
        const z = Math.round(traffic.zoom) + dz;
        if (z < getMinZoom() || z >= CLUSTER_FETCH_MAX_ZOOM) continue;
        const view = boundsAt(z);
        const cached = clusterCache.find(view, (cz) => cz === z, Date.now());
        if (cached && Date.now() - cached.fetchedAt < VIEW_CACHE_FRESH_MS) continue;
        const grid = declutterCellDeg(z, planeBoxSize(z));
        const requestBounds = snapBounds(view, grid * 2);
        const previous = clusterCache.find(requestBounds, (cz) => cz === z, Date.now())?.data.planes ?? [];
        fetchLiveOverview(requestBounds, grid, controller.signal)
          .then((overview) => {
            const fetchedAt = Date.now();
            const planes: AsOfMarker[] = keepCellWinners(previous, stamp(overview.planes, fetchedAt), grid, fetchedAt);
            clusterCache.put({ zoom: z, bbox: requestBounds, data: { ...overview, planes }, fetchedAt });
          })
          .catch(() => {});
      }
    }, PREFETCH_DELAY_MS);
  }

  function handleViewportChange(nextBounds: Bounds, nextZoom: number, immediate = false): void {
    const wasZoomedOut = traffic.zoom < CLUSTER_FETCH_MAX_ZOOM;
    traffic.bounds = nextBounds;
    traffic.zoom = nextZoom;
    store.set("zoom", nextZoom);
    if ((nextZoom < CLUSTER_FETCH_MAX_ZOOM) !== wasZoomedOut) lastAppliedView = null;
    traffic.viewChanged = true;
    // Frames held for the view we just left are stale: drop them and their timer
    // rather than let them release into the new view (see clearArrivals).
    clearArrivals();
    renderAircraftLayer(); // icon sizes and what overlaps change with the zoom: redraw now, independent of the fetch below
    // A view we've seen recently is drawn right away, before the debounce.
    applyCachedView(Date.now());

    // Whatever is in flight was for a viewport that no longer exists.
    cancelPrefetch();
    viewportAbort?.abort();
    viewportAbort = null;
    scheduleViewportFetch(immediate);
  }

  return {
    handleViewportChange,
    fetchViewport,
    viewportInFlight: () => viewportAbort !== null,
  };
}
