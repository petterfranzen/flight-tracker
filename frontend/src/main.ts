import { Store } from "./state/store";
import { createInitialState } from "./state/initialState";
import type { AppState, AppStore } from "./state/appState";
import { h, clear } from "./ui/h";
import { AIRCRAFT_KEY, ROUTES_KEY, loadFavoriteAircraft, loadFavoriteRoutes, toggleFavoriteAircraft, toggleFavoriteRoute } from "./favorites";
import { WATCHED_KEY, loadWatched, saveWatched, watchKey, type WatchedFlight } from "./watchlist";
import { retireListCookie } from "./persist";
import type { AirportSelection, Bounds, LiveMarker, LiveOverview, SelectedPosition } from "./types/flight";
import {
  fetchLiveCount,
  fetchPollingStatus,
  restartPolling,
  searchSchedule,
  searchScheduleWithStatus,
  subscribeLiveFeed,
  type ScheduledFlight,
} from "./api/flightApi";
import { everReached, onReachabilityChange, watchNetwork } from "./api/reachability";
import { NOTIFY_ENABLED, notificationPermission, showOsNotification } from "./notify/notifier";
import { loadNotifyState, saveNotifyState, pruneNotifyState, emptyState, forgetFlight, startHourlyPrune } from "./notify/state";
import { chooseChannel, observeFlight } from "./notify/detect";
import { commitNotifyPoll, type NotifyOutcome } from "./notify/poll";
import { applyStandaloneViewport } from "./ui/standaloneViewport";
import { boundsFromMap, createFollowSelected, createMap, GPUInitializationError, SELECTED_MIN_ZOOM, type FlightMap, type FollowSelectedHandle } from "./map/map";
import { createPlaneLayer, type PlaneLayerHandle } from "./map/planes";
import { newDeclutterMemory } from "./map/declutter";
import { pickDrawSet } from "./map/drawSet";
import { perf, resetPerf } from "./map/perf";
import { isSmallScreen } from "./map/screen";
import { mountSavedView } from "./map/savedView";
import { applyOpeningView } from "./map/openingView";
import { createTrafficState, type TrafficState } from "./map/traffic";
import { agedIds } from "./map/staleness";
import { createRouteLayer } from "./map/route";
import { displayedPosition } from "./map/gatePlacement";
import { createUncertaintyLayer } from "./map/uncertainty";
import * as scaleBar from "./ui/scaleBar";
import * as flightSearch from "./ui/flightSearch";
import * as favoritesPanel from "./ui/favoritesPanel";
import * as watchToast from "./ui/watchToast";
import * as flightResume from "./ui/flightResume";
import { mountLastFlight } from "./selection/lastFlight";
import * as legend from "./ui/legend";
import * as locate from "./ui/locate";
import * as pointPick from "./ui/pointPick";
import * as profileMenu from "./ui/profileMenu";
import * as installPrompt from "./ui/installPrompt";
import * as offlineBanner from "./ui/offlineBanner";
import * as dossierPanel from "./ui/dossierPanel";
import * as linkNotice from "./ui/linkNotice";
import * as openLink from "./ui/openLink";
import * as panelHistory from "./ui/panelHistory";
import * as bootScreen from "./ui/bootScreen";
import * as resumeDialog from "./ui/resumeDialog";
import * as webglNotice from "./ui/webglNotice";
import { createTrackedChip } from "./ui/trackedChip";
import { createFavoriteActions, type FavoriteActions } from "./ui/favoriteActions";
import { createWatchFollow, type WatchFollow } from "./watchFollow";
import { createFetchCycle, type FetchCycle } from "./fetchCycle";
import { createGateTracker, type GateTracker } from "./selection/gate";
import { createTrail, type Trail } from "./selection/trail";
import { wireAirportFlights } from "./selection/airportFlights";
import { createSelectionPolls, type SelectionPolls } from "./selection/polls";
import { createSelectionActions, type SelectionActions } from "./selection/actions";
import { createSelectionLifecycle } from "./selection/lifecycle";
import { createLivePushes, type LivePushes } from "./livePushes";
import { createViewportData, type ViewportData } from "./map/viewportData";
// Self-hosted cyberpunk face (latin subset).
import "@fontsource/jetbrains-mono/latin-500.css";
import "@fontsource/jetbrains-mono/latin-600.css";
import "@fontsource/jetbrains-mono/latin-700.css";
import "./components/FlightMap.css"; // app-shell/header/details-panel/tracked-chip/resume-dialog styles — kept unchanged

// See the comment block above FETCH_INTERVAL_MS in the original FlightMap.tsx
// for the full "watch lifecycle" picture this drives.
const FETCH_INTERVAL_MS = 72_000;
// While coverage is lost the estimate's radius grows, so the status is refetched this often.
const COVERAGE_LOST_REFETCH_MS = 15_000;
// While the landing is only inferred a provider may confirm it, and while it is confirmed without a gate
// (LANDED_CONFIRMED) the gate may follow, at any time.
const LANDED_REFETCH_MS = 60_000;
const FETCH_STOP_MS = 5 * 60_000;
// The static OSM gate index (gateIndex.ts) resolves a gate at any zoom, so the one-time
// fly-to is only for an airport it does not carry: the basemap's own gate points (the
// fallback in map.findGate) live in the zoom-14 tiles, which load from this app zoom. From
// here a view that shows the plane has those tiles loaded or loading, so a gate that is
// still missing is not in the map and moving the camera would not find it.
const GATE_TILE_ZOOM = 15;
// Where the one-time fly-to to a confirmed gate goes.
const GATE_LOOKUP_ZOOM = 16;
// A provider ref the index does not carry, on a plane on the ground: snap to a
// stand this close to the last report (a parked plane is within a few metres of
// its stand; a taxiing one is not).
const STAND_SNAP_M = 60;
const DIALOG_STOP_MS = 5 * 60_000;

// Below this zoom the map asks the server for a thinned-out set (one plane per
// half-icon cell, first discovered first — see fetchLiveOverview) instead of
// every aircraft in view. There are no clusters: planes whose icons would
// overlap are hidden, the first discovered one stays (map/declutter.ts).
const CLUSTER_FETCH_MAX_ZOOM = 8;

// A drag or wheel-zoom fires a burst of moveends; only the one the user
// settles on is worth a request.
const VIEWPORT_DEBOUNCE_MS = 250;
// WebSocket pushes arrive one aircraft per frame — hundreds to thousands per
// poll cycle. They're coalesced (latest per icao24) and applied in one
// render at most this often, instead of one full re-render per frame.
const WS_FLUSH_MS = 250;

// View cache (map/viewCache.ts): a cached view this fresh is shown without
// asking the server again; older but still usable ones are shown at once
// and revalidated in the background; past VIEW_CACHE_MAX_AGE_MS they're
// not shown at all.
const VIEW_CACHE_FRESH_MS = 8_000;
// Zoomed out, the overview's aircraft get no live pushes (the server only
// pushes the individual-marker viewport), so it is refetched on this cadence.
const OVERVIEW_REFRESH_MS = 10_000;
// Individual positions go stale much faster than cluster counts: a cached
// /live view is still drawn at once, but older than this it's re-fetched
// in the background so markers correct within one round trip.
const LIVE_CACHE_FRESH_MS = 3_000;
const VIEW_CACHE_MAX_AGE_MS = 5 * 60_000;
const VIEW_CACHE_MAX_ENTRIES = 40;

// The most planes drawn at once. Planes are drawn by the map (map/planes.ts),
// but every render projects the candidates and re-sends the drawn set to the
// map's worker, and a dense view past a few hundred icons reads as noise
// anyway; a phone has a fraction of a laptop's CPU. Above it, planes are
// spaced further apart rather than cut off.
const MAX_DRAWN_MARKERS = 300;
const MAX_DRAWN_MARKERS_SMALL_SCREEN = 150;

// How long the view must sit still before the zoom levels either side of it are
// fetched in the background, so the next zoom step is drawn from cache.
const PREFETCH_DELAY_MS = 600;

// A view that has just changed is still being learnt: /live carries part of it
// and the rest follows as WebSocket frames, report by report, over several
// seconds. Aircraft those frames bring that the snapshot did not have are held
// for this long after the view changes and drawn together in one update, not
// one by one (#151): until none has arrived for FILL_QUIET_MS, or FILL_MAX_MS
// after the first. Later arrivals, in a view that has settled, are drawn as
// they land.
const FILL_SETTLE_MS = 8_000;
const FILL_MIN_SNAPSHOT = 5;
const FILL_QUIET_MS = 4_000;
const FILL_MAX_MS = 12_000;

// Fraction of the view's size drawn beyond each edge.
// Wide enough that a pan or a one-level zoom-out lands on planes that are already there.
const RENDER_MARGIN = 0.4;

/** The page's DOM skeleton: the roots every UI module mounts into. */
interface Shell {
  appShell: HTMLElement;
  appHeader: HTMLElement;
  bootScreenRoot: HTMLElement;
  leftOverlayStack: HTMLElement;
  trackedChipRoot: HTMLElement;
  resumeDialogRoot: HTMLElement;
  watchToastRoot: HTMLElement;
  linkNoticeRoot: HTMLElement;
  mapRoot: HTMLElement;
  dossierRoot: HTMLElement;
}

/**
 * The one service worker (public/sw.js): the app opens without a network,
 * Chrome shows "Install app", and #82 gets registration.showNotification() on
 * Android and installed iOS. After `load`, so that keeping the app's files
 * never competes with opening it.
 */
function registerWorker(): void {
  if (!("serviceWorker" in navigator)) return;
  const register = (): void => {
    navigator.serviceWorker.register("/sw.js").catch(() => {
      // Private mode / storage disabled: the app works without it.
    });
  };
  if (document.readyState === "complete") register();
  else window.addEventListener("load", register, { once: true });
}

/** The server can be reached again: catch up on what was missed. */
function wireRecovery(map: FlightMap, feeds: Feeds): void {
  onReachabilityChange((state) => {
    if (state !== "online") return;
    // Opened from the kept copy, with nothing loaded at all: start over.
    if (!everReached()) {
      location.reload();
      return;
    }
    feeds.fetchCycle.refresh();
    map.retryFailedTiles();
  });
}

function buildShell(): Shell {
  const rootEl = document.getElementById("root");
  if (!rootEl) throw new Error("#root not found");

  // ---- DOM skeleton (mirrors the original FlightMap.tsx JSX order; no
  // CSS in this app depends on direct-child/sibling combinators, so the
  // extra per-module wrapper divs below are free). ----
  const appShell = h("div", { className: "app-shell" });
  const bootScreenRoot = h("div");
  const leftOverlayStack = h("div", { className: "left-overlay-stack" });
  // A stable polite live region for the Active/Seen counts: aria-live lives on
  // this wrapper (created once) rather than on .tracked-chip, which
  // renderTrackedChip rebuilds on every change — a live region that is itself
  // replaced each tick is not reliably announced.
  const trackedChipRoot = h("div", { "aria-live": "polite", "aria-atomic": "true" });
  const resumeDialogRoot = h("div");
  const watchToastRoot = h("div");
  const linkNoticeRoot = h("div", { className: "link-notice-anchor" }); // between the map and the phone sheet, so it stays above that
  const mapRoot = h("div");
  const dossierRoot = h("div");
  offlineBanner.mount(appShell); // before the drawers, which cover it when open
  appShell.append(bootScreenRoot, leftOverlayStack, trackedChipRoot, resumeDialogRoot, watchToastRoot, mapRoot, linkNoticeRoot, dossierRoot);
  rootEl.appendChild(appShell);

  // PWA install control (#85), phones and tablets only: shown when the browser offers an
  // install prompt (Android), or as a one-line Share > Add to
  // Home Screen hint on iOS. It hides itself when already standalone and
  // remembers a dismissal. See ui/installPrompt.ts.
  installPrompt.mount(appShell);
  // Installed iOS app: mark standalone for the WebKit 301108 workaround; ?vpdebug readout.
  applyStandaloneViewport();

  registerWorker();

  const appHeader = h("header", { className: "app-header" }, h("h1", null, "Netwatch Skygrid"), h("p", { className: "app-header-subtitle" }, "Live aircraft positions"));
  leftOverlayStack.appendChild(appHeader);

  return { appShell, appHeader, bootScreenRoot, leftOverlayStack, trackedChipRoot, resumeDialogRoot, watchToastRoot, linkNoticeRoot, mapRoot, dossierRoot };
}

/** What the data feeds (createFeeds) need from the map scene, which is built after them. */
interface SceneHooks {
  renderAircraftLayer: () => void;
  appendTrail: (p: LiveMarker) => void;
  getMinZoom: () => number;
  boundsAt: (zoom: number) => Bounds;
}

/** The data feeds: viewport fetches, live pushes, the watched-flight follow, favourites and the fetch cycle. */
interface Feeds {
  viewportData: ViewportData;
  livePushes: LivePushes;
  watchFollow: WatchFollow;
  favoriteActions: FavoriteActions;
  fetchCycle: FetchCycle;
}

// Every feed is inert at construction; they reach the scene only through `scene`.
function createFeeds(store: AppStore, traffic: TrafficState, actions: SelectionActions, scene: SceneHooks): Feeds {
  // ---- viewport data (src/map/viewportData.ts) ----
  // Inert at construction: nothing is fetched until the first viewport change.
  const viewportData = createViewportData({
    store,
    traffic,
    renderAircraftLayer: () => scene.renderAircraftLayer(),
    clearArrivals: () => livePushes.clearArrivals(),
    appendTrail: (p) => scene.appendTrail(p),
    scheduleViewportFetch: (immediate) => fetchCycle.scheduleViewportFetch(immediate),
    cancelViewportFetch: () => fetchCycle.cancelViewportFetch(),
    getMinZoom: () => scene.getMinZoom(),
    boundsAt: (zoom) => scene.boundsAt(zoom),
    CLUSTER_FETCH_MAX_ZOOM,
    RENDER_MARGIN,
    VIEW_CACHE_FRESH_MS,
    LIVE_CACHE_FRESH_MS,
    VIEW_CACHE_MAX_AGE_MS,
    VIEW_CACHE_MAX_ENTRIES,
    PREFETCH_DELAY_MS,
    FILL_SETTLE_MS,
    FILL_MIN_SNAPSHOT,
  });

  // ---- live push feed (src/livePushes.ts) ----
  // Inert at construction: no timer starts until the first frame.
  const livePushes = createLivePushes({
    store,
    traffic,
    renderAircraftLayer: () => scene.renderAircraftLayer(),
    appendTrail: (p) => scene.appendTrail(p),
    CLUSTER_FETCH_MAX_ZOOM,
    RENDER_MARGIN,
    WS_FLUSH_MS,
    FILL_QUIET_MS,
    FILL_MAX_MS,
  });

  // ---- watched flights: the background follow (src/watchFollow.ts) ----
  const watchFollow = createWatchFollow({
    store,
    positions: () => traffic.positions,
    renderAircraftLayer: () => scene.renderAircraftLayer(),
    selectAircraft: (marker) => actions.handleSelectAircraft(marker),
  });
  (window as any).__watchedLive = watchFollow.watchedLive;

  // ---- favorites ----
  const favoriteActions = createFavoriteActions({
    store,
    toggleFavoriteAircraft,
    toggleFavoriteRoute,
  });

  // ---- fetch cycle (src/fetchCycle.ts) ----
  const fetchCycle = createFetchCycle({
    store,
    fetchViewport: () => viewportData.fetchViewport(),
    viewportInFlight: () => viewportData.viewportInFlight(),
    zoomedOut: () => traffic.zoom < CLUSTER_FETCH_MAX_ZOOM,
    restartPolling: () => restartPolling(),
    viewportDebounceMs: VIEWPORT_DEBOUNCE_MS,
    fetchIntervalMs: FETCH_INTERVAL_MS,
    fetchStopMs: FETCH_STOP_MS,
    overviewRefreshMs: OVERVIEW_REFRESH_MS,
    dialogStopMs: DIALOG_STOP_MS,
  });

  return { viewportData, livePushes, watchFollow, favoriteActions, fetchCycle };
}

/** The map, its layers and the selection's gate, trail and polls. */
interface Scene {
  map: FlightMap;
  gate: GateTracker;
  trail: Trail;
  polls: SelectionPolls;
  followSelected: FollowSelectedHandle;
  renderAircraftLayer: () => void;
}

function createScene(mapRoot: HTMLElement, store: AppStore, traffic: TrafficState, feeds: Feeds, actions: SelectionActions): Scene {
  // ---- map + layers ----
  // Layer order on the map, bottom to top: basemap, airports, the trail,
  // planes, the selected plane (each module adds its layers below the next).
  const mapController = createMap(mapRoot, feeds.viewportData.handleViewportChange, (ready) => store.set("basemapReady", ready));
  const map = mapController.map;

  // ---- gate tracker (src/selection/gate.ts) ----
  // Inert at construction: the tracker reads nothing until its first call.
  const gate = createGateTracker({
    store,
    map,
    renderAircraftLayer: () => renderAircraftLayer(),
    drawRoute: () => trail.draw(),
    GATE_TILE_ZOOM,
    GATE_LOOKUP_ZOOM,
    STAND_SNAP_M,
  });
  map.onUserMoveStart(() => {
    gate.onUserMove();
  });
  // ?debug: a read-only diagnostics panel for a misbehaving device (ui/debugOverlay.ts).
  if (new URLSearchParams(location.search).has("debug")) import("./ui/debugOverlay").then((m) => m.mountDebugOverlay(map)).catch(() => {});
  const planeLayer = createPlaneLayer(map, actions.handleSelectAircraft);
  const routeLayer = createRouteLayer(map);
  // ---- trail (src/selection/trail.ts) ----
  // Inert at construction: the trail draws nothing until its first call.
  const trail = createTrail({ store, routeLayer, currentGateDisplay: () => gate.currentGateDisplay() });
  const uncertaintyLayer = createUncertaintyLayer(map);
  // ---- selection polls (src/selection/polls.ts) ----
  // Inert at construction: no timer starts until onSelectedIdChanged calls start().
  const polls = createSelectionPolls({
    store,
    positions: traffic.positions,
    uncertaintyLayer,
    renderAircraftLayer: () => renderAircraftLayer(),
    appendTrail: (p) => trail.append(p),
    trailHasReports: () => trail.hasReports(),
    onGateStatus: (status) => gate.onGateStatus(status),
    FETCH_INTERVAL_MS,
    COVERAGE_LOST_REFETCH_MS,
    LANDED_REFETCH_MS,
  });
  const followSelected = createFollowSelected(map, (offScreen) => store.set("planeOffScreen", offScreen));
  const renderAircraftLayer = createAircraftRenderer({ store, traffic, map, planeLayer, gate, watchFollow: feeds.watchFollow });

  return { map, gate, trail, polls, followSelected, renderAircraftLayer };
}

interface AircraftRendererDeps {
  store: AppStore;
  traffic: TrafficState;
  map: FlightMap;
  planeLayer: PlaneLayerHandle;
  gate: GateTracker;
  watchFollow: WatchFollow;
}

// ---- aircraft rendering ----
function createAircraftRenderer({ store, traffic, map, planeLayer, gate, watchFollow }: AircraftRendererDeps): () => void {
  // Which planes were drawn last time, so a pan keeps them (see pickNonOverlapping).
  const declutterMemory = newDeclutterMemory();
  return function renderAircraftLayer(): void {
    const t0 = performance.now();
    const selectedId = store.get("selectedId");
    const reportedPos = store.get("selectedPos");
    // At its confirmed gate, not at its last (old) report: a display state only.
    const selectedPos = reportedPos ? displayedPosition(reportedPos, gate.currentGateDisplay()) : null;
    const nowMs = Date.now();
    const watchedIds = watchFollow.watchedIcao24s();
    // Which planes are drawn (map/drawSet.ts).
    const { drawn, spacingBox, spacingKey: spacingKeyFor } = pickDrawSet({
      traffic,
      selectedId,
      selectedPos,
      watchedIds,
      watchedLive: watchFollow.watchedLive,
      nowMs,
      project: (lat, lon) => map.project(lat, lon),
      maxDrawn: isSmallScreen() ? MAX_DRAWN_MARKERS_SMALL_SCREEN : MAX_DRAWN_MARKERS,
      memory: declutterMemory,
      CLUSTER_FETCH_MAX_ZOOM,
      RENDER_MARGIN,
    });
    // Test hook: tests read what this render used (tests/helpers.ts
    // declutterSpacing) -- the wiring itself is what those specs guard, so a
    // reverted call site fails them.
    map.declutterSpacing = { box: spacingBox, key: spacingKeyFor, spacing: declutterMemory.spacing };

    const updateStart = performance.now();
    planeLayer.update({
      unselected: drawn,
      selectedPos,
      // Reports older than 2 h are drawn dimmed (see map/staleness.ts).
      dimmed: agedIds(drawn, nowMs),
      watched: watchedIds,
    });
    perf.parts.update += performance.now() - updateStart;

    const renderMs = performance.now() - t0;
    perf.render.calls++;
    perf.render.totalMs += renderMs;
    perf.render.lastMs = renderMs;
    if (renderMs > perf.render.maxMs) perf.render.maxMs = renderMs;
  };
}

// ---- wire real actions into the store now that every closure exists ----
function wireStoreActions(store: AppStore, map: FlightMap, actions: SelectionActions, feeds: Feeds): void {
  const { favoriteActions, fetchCycle, watchFollow } = feeds;
  store.set("selectAircraft", actions.handleSelectAircraft);
  store.set("goToAirport", (ap) => {
    actions.handleSelectAirport(ap);
    map.resize(); // the phone sheet just took its part of the screen
    map.flyTo([ap.lat, ap.lon], Math.max(map.getZoom(), SELECTED_MIN_ZOOM), 800);
  });
  store.set("closeAircraftPanel", actions.closeAircraftPanel);
  store.set("closeAirportPanel", actions.closeAirportPanel);
  store.set("toggleDossierExpanded", actions.toggleDossierExpanded);
  store.set("requestFocusPlane", actions.requestFocusPlane);
  store.set("toggleAircraftFavorite", favoriteActions.toggleAircraftFavorite);
  store.set("toggleRouteFavorite", favoriteActions.toggleRouteFavorite);
  store.set("removeFavoriteAircraft", favoriteActions.removeFavoriteAircraft);
  store.set("removeFavoriteRoute", favoriteActions.removeFavoriteRoute);
  store.set("resumeTracking", fetchCycle.start);
  store.set("dismissResumeDialog", () => store.set("showResumeDialog", false));
  store.set("watchFlight", watchFollow.watchFlight);
  store.set("unwatchFlight", watchFollow.unwatchFlight);
  store.set("goToWatched", watchFollow.goToWatched);
  store.set("goToFlight", watchFollow.goToFlight);
  store.set("dismissDepartureToast", watchFollow.dismissDepartureToast);
  store.set("dismissWatchNotice", watchFollow.dismissWatchNotice);
}

// ---- UI modules ----
function mountUi(shell: Shell, store: AppStore, map: FlightMap, traffic: TrafficState, actions: SelectionActions, watchFollow: WatchFollow): void {
  const { leftOverlayStack } = shell;
  scaleBar.mount(map);
  import("./ui/defaultAirports").then((mod) => mod.mount(map, actions.handleSelectAirport));
  // Watched, not-yet-airborne flights: their origin airport ringed and labelled.
  import("./ui/watchedAirports").then((mod) => mod.mount(map, store));

  flightSearch.mount(leftOverlayStack, store);
  // "Point at a plane" (section9-hq#462), phones and tablets only: its button goes in the search panel (so after it); ranks these planes by compass bearing.
  pointPick.mount(
    leftOverlayStack,
    store,
    () => [...traffic.positions.values(), ...traffic.overviewPlanes],
    () => (traffic.zoom >= CLUSTER_FETCH_MAX_ZOOM ? traffic.bounds : null), // zoomed out, the overview is thinned
  );
  favoritesPanel.mount(leftOverlayStack, store);
  legend.mount(leftOverlayStack, store);
  // "Go to my location" (section9-hq#263): asks the browser, flies the map
  // there and marks it with a GL dot. Nothing leaves the page.
  locate.mount(leftOverlayStack, map);
  // Optional sign-in (section9-hq #261 step 7): asks GET /api/auth/providers; renders nothing when it offers no sign-in.
  // When it does, favourites and watched flights exist only while signed in (section9-hq #575).
  const requestSignIn = profileMenu.mount(leftOverlayStack, shell.appHeader, (state) => {
    const lists = state !== "signedOut";
    store.set("favoriteRoutes", lists ? loadFavoriteRoutes() : []);
    store.set("favoriteAircraft", lists ? loadFavoriteAircraft() : []);
    watchFollow.setWatched(lists ? loadWatched() : []);
    store.set("profileState", state);
  });
  store.set("requestSignIn", requestSignIn);
  bootScreen.mount(shell.bootScreenRoot, store);
  resumeDialog.mount(shell.resumeDialogRoot, store);
  dossierPanel.mount(shell.dossierRoot, store);
  panelHistory.mount(store); // Back closes the open panel; the address names it
  watchToast.mount(shell.watchToastRoot, store);
  linkNotice.mount(shell.linkNoticeRoot, store);
  flightResume.mount(shell.watchToastRoot, store); // offers the flight open at the last visit
  mountLastFlight(store); // after flightResume has read the stored one

  // Tracked-chip: inline (not a separate component in the original either).
  const trackedChip = createTrackedChip({ root: shell.trackedChipRoot, store });
  trackedChip.mount();
}

// ---- follow-selected wiring ----
function wireFollowSelected(store: AppStore, followSelected: FollowSelectedHandle, gate: GateTracker): void {
  function syncFollowSelected(): void {
    const selectedPos = store.get("selectedPos");
    // The map draws the plane at its confirmed gate when it has one (see
    // renderAircraftLayer), so the camera must follow the drawn point, not
    // the raw report: centring on the report leaves the marker off screen the
    // moment the status moves it to the gate.
    const drawn = selectedPos ? displayedPosition(selectedPos, gate.currentGateDisplay()) : null;
    followSelected.update({
      selectedId: store.get("selectedId"),
      positionId: selectedPos?.icao24 ?? null,
      positionFresh: store.get("selectedPosFresh"),
      lat: drawn?.latitude ?? null,
      lon: drawn?.longitude ?? null,
      onGround: selectedPos?.onGround ?? null,
      velocityMs: selectedPos?.velocityMs ?? null,
      sheetExpanded: store.get("dossierExpanded"),
      focusRequest: store.get("focusRequest"),
    });
  }
  store.subscribeMany(["selectedId", "selectedPos", "selectedPosFresh", "dossierExpanded", "focusRequest"], syncFollowSelected);
}

// While the phone sheet is expanded the map (and the FAB column beside it)
// is squeezed into the strip above it: the sheet's top edge crossed the
// column's lower buttons, leaving a control visible but only half tappable
// (#421). Publish the sheet's top as --sheet-top for the column's clip
// (FlightMap.css); recomputed on every position update too, so it tracks the
// sheet's height transition and any later change of its content. Desktop
// never sets dossierExpanded, so this is a no-op there.
function wireStackClip(store: AppStore): void {
  function syncStackClip(): void {
    const top = expandedSheetTop();
    if (top === null) {
      document.documentElement.style.removeProperty("--sheet-top");
    } else {
      document.documentElement.style.setProperty("--sheet-top", `${top}px`);
    }
  }
  /** The expanded phone sheet's top edge, or null while it is not expanded (or not rendered). */
  function expandedSheetTop(): number | null {
    if (!store.get("dossierExpanded")) return null;
    const panel = document.querySelector(".details-panel");
    return panel ? panel.getBoundingClientRect().top : null;
  }
  store.subscribeMany(["dossierExpanded", "selectedPos", "selectedPosFresh"], syncStackClip);
  window.addEventListener("resize", syncStackClip);
}

// ---- per-selection effect wiring ----
function wireSelection(store: AppStore, scene: Scene): void {
  const { gate, trail } = scene;
  const onSelectedIdChanged = createSelectionLifecycle({ store, polls: scene.polls, gate, trail });
  store.subscribe("selectedId", onSelectedIdChanged);
  store.subscribe("selectedPos", trail.draw); // the trail ends at the marker, wherever it moves
  scene.map.on("sourcedata", gate.resolveGate); // the gate's tile may arrive after the status

  // The gate index is a chunk of its own (gateIndex.ts): start fetching it with
  // the app, and answer whatever the selection asked for while it was in flight.
  gate.loadIndex();
  onSelectedIdChanged(); // selectedId starts null — harmless initial reset
}

// ---- mount-only effects ----
function startFeeds(store: AppStore, feeds: Feeds): void {
  // Page load is one of the two callers of /api/agents/restart (the other
  // is the Resume button) — and only when the poll window is closed.
  fetchPollingStatus()
    .then((status) => {
      if (!status.active) return restartPolling();
    })
    .catch(() => {});
  fetchLiveCount()
    .then((n) => store.set("trackedCount", n))
    .catch(() => {});
  fetchLiveCount(false)
    .then((n) => store.set("seenCount", n))
    .catch(() => {});

  // A reconnect is this feed's teardown: held frames are dropped so the next
  // snapshot is the source of truth again (see clearArrivals).
  subscribeLiveFeed(feeds.livePushes.onLivePush, { onReconnect: feeds.livePushes.clearArrivals });

  feeds.fetchCycle.restart(); // generation 0
  feeds.watchFollow.startWatchPoll(); // watched flights, whether or not the search panel is open
  if (NOTIFY_ENABLED) {
    // #82 design §2: prune expired notification state on load and once an hour.
    // The disposer runs on pagehide so the interval is cleared when the page
    // goes away instead of staying alive behind it.
    window.addEventListener("pagehide", startHourlyPrune(), { once: true });
  }
}

function boot(): void {
  for (const key of [ROUTES_KEY, AIRCRAFT_KEY, WATCHED_KEY]) retireListCookie(key);
  const shell = buildShell();

  // ---- store ----
  const state: AppState = createInitialState();
  const store = new Store<AppState>(state);
  // Test seam for the performance profile (src/map/perf.ts).
  window.__flightPerf = perf;
  window.__flightPerfReset = resetPerf;

  // What the map draws, the view it draws it for and the fill window (src/map/traffic.ts).
  const traffic = createTrafficState();
  const actions = createSelectionActions(store, traffic);
  // The feeds reach the scene lazily: none of these runs before the scene exists.
  const feeds = createFeeds(store, traffic, actions, {
    renderAircraftLayer: () => scene.renderAircraftLayer(),
    appendTrail: (p) => scene.trail.append(p),
    getMinZoom: () => scene.map.getMinZoom(),
    boundsAt: (zoom) => scene.map.boundsAt(zoom),
  });
  const scene = createScene(shell.mapRoot, store, traffic, feeds, actions);
  const { map } = scene;

  wireStoreActions(store, map, actions, feeds);
  mountUi(shell, store, map, traffic, actions, feeds.watchFollow);
  wireFollowSelected(store, scene.followSelected, scene.gate);
  wireStackClip(store);
  wireSelection(store, scene);
  wireAirportFlights(store);
  watchNetwork();
  wireRecovery(map, feeds);
  startFeeds(store, feeds);

  // Remember the view the user settles on, so the next visit opens there
  // (map/savedView.ts). Only a user move counts, so a flyTo or the dev tool's
  // framing never overwrites it.
  mountSavedView(map, () => store.get("selectedId") != null);

  // Initial viewport report — equivalent to the original ViewportReporter's
  // own mount-time call, fired only now that every layer it can cascade
  // into (markers, clusters, route) exists. The opening view
  // (map/openingView.ts) goes first.
  const openingView = applyOpeningView(map, shell.mapRoot);
  openLink.mount(store, openingView); // the flight or airport in the page's address
  openingView.then(() => {
    feeds.viewportData.handleViewportChange(boundsFromMap(map), map.getZoom(), true);
    // Tests drive the map only after this (tests/helpers.ts waitForMapReady):
    // until here the opening view can still move it, and its first request
    // would land on top of the test's own.
    shell.mapRoot.dataset.ready = "true";
  });
}

try {
  boot();
} catch (err) {
  // No WebGL2 for the map: say how to turn it on instead of leaving a dead
  // page. createMap is the first thing in boot() that can throw this, before
  // any fetch, timer or live feed has started, so there's nothing to stop.
  if (!(err instanceof GPUInitializationError)) throw err;
  console.error(err);
  webglNotice.mount(document.getElementById("root")!, err.statusMessage);
}
