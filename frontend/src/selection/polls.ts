import type { AppStore } from "../state/appState";
import type { LiveMarker, TrackStatus } from "../types/flight";
import { fetchFlightLive, fetchFlightStatus } from "../api/flightApi";
import { newerOf, type AsOfMarker } from "../map/asOf";
import type { UncertaintyLayerHandle } from "../map/uncertainty";

/**
 * The selected aircraft's polls: its priority /live poll, its coverage-gap
 * status poll and the "now" ticker, split out of boot() with their comments.
 *
 * Inert at construction: no timer starts and nothing is fetched until
 * `start()`. The store, the positions map, the uncertainty layer and the
 * three intervals arrive through `deps`; the aircraft render, the trail and
 * the gate tracker through arrow callbacks, so this module keeps no import of
 * main.ts or of the other selection modules. The selection sequence counter
 * stays in boot(); the status poll keeps its own `statusSeq`.
 */
export interface SelectionPollsDeps {
  store: AppStore;
  /** boot()'s viewport positions: the poll and the estimate keep the selected plane's entry current. */
  positions: Map<string, AsOfMarker>;
  uncertaintyLayer: UncertaintyLayerHandle;
  renderAircraftLayer: () => void;
  /** A report for the selected plane: extends or moves the trail. */
  appendTrail: (p: LiveMarker) => void;
  /** Whether the trail has a real report yet. */
  trailHasReports: () => boolean;
  /** The selected plane's status changed (gate tracker). */
  onGateStatus: (status: TrackStatus | null) => void;
  /** The priority poll's interval. */
  FETCH_INTERVAL_MS: number;
  /** While coverage is lost the status is refetched this often. */
  COVERAGE_LOST_REFETCH_MS: number;
  /** While the landing is inferred (or confirmed without a gate) the status is refetched this often. */
  LANDED_REFETCH_MS: number;
}

export interface SelectionPolls {
  /** Stop every poll and the ticker (priority poll, status poll, "now" ticker, in that order). */
  stop: () => void;
  /** A new selection: start the "now" ticker, then the priority poll. */
  start: (icao24: string) => void;
}

export function createSelectionPolls(deps: SelectionPollsDeps): SelectionPolls {
  const { store, positions, uncertaintyLayer, renderAircraftLayer, appendTrail, trailHasReports, onGateStatus, FETCH_INTERVAL_MS, COVERAGE_LOST_REFETCH_MS, LANDED_REFETCH_MS } = deps;

  let nowMsTimer: ReturnType<typeof setInterval> | null = null;
  let priorityPollTimer: ReturnType<typeof setInterval> | null = null;

  function stopPriorityPoll(): void {
    if (priorityPollTimer) clearInterval(priorityPollTimer);
    priorityPollTimer = null;
  }
  // ---- coverage-gap status of the selected plane ----
  // Fetched with every priority poll; while coverage is lost it is also
  // refetched on its own timer, so the uncertainty cone keeps growing, and
  // while the landing is inferred more slowly, so a confirmation shows up
  // without reselecting.
  let statusTimer: ReturnType<typeof setInterval> | null = null;
  let statusTimerMs = 0;
  let statusSeq = 0;
  function stopStatusPoll(): void {
    if (statusTimer) clearInterval(statusTimer);
    statusTimer = null;
    statusSeq++; // anything still in flight is for a previous selection
    store.set("trackStatus", null);
    uncertaintyLayer.update(null);
  }
  /**
   * The cone refreshes every 15 s while coverage is lost, but the /live poll
   * (which also dead-reckons) only runs every 72 s, so without this the
   * marker would trail the cone's centre by minutes of flight. The marker
   * takes the estimate's position and keeps its heading; its observedAt is
   * unchanged, so the trail treats it as a movable tip, not a new fix.
   */
  function moveSelectedToEstimate(icao24: string, status: TrackStatus): void {
    const applied = estimateToApply(icao24, status);
    if (!applied) return;
    const moved = { ...applied.prev, latitude: applied.est.lat, longitude: applied.est.lon, asOf: Date.now() };
    syncKnownPosition(icao24, moved);
    store.set("selectedPos", moved);
    if (trailHasReports()) appendTrail(moved);
    renderAircraftLayer();
  }
  /**
   * The estimate to apply to the selected marker, or null when there is
   * nothing to do: no estimate, another (or no) plane selected, a report
   * newer than this status already on screen, or the marker already at it.
   */
  function estimateToApply(icao24: string, status: TrackStatus) {
    const est = status.estimate;
    const prev = store.get("selectedPos");
    if (!est || prev?.icao24 !== icao24) return null;
    // A real report newer than this status is already on screen: the status is the stale one.
    if (Date.parse(prev.observedAt) > Date.parse(status.lastSeenAt)) return null;
    if (prev.latitude === est.lat && prev.longitude === est.lon) return null;
    return { est, prev };
  }
  /** Keeps the viewport positions entry for `icao24` in step with an estimate that is newer than it. */
  function syncKnownPosition(icao24: string, moved: AsOfMarker): void {
    const known = positions.get(icao24);
    // The estimate is the freshest position there is (dead-reckoned to now), so
    // its as-of is now: a snapshot of the same report that lands later must not
    // pull the marker back to the raw position.
    if (known && moved.asOf >= known.asOf) positions.set(icao24, { ...known, latitude: moved.latitude, longitude: moved.longitude, asOf: moved.asOf });
  }
  /** How often this status wants its own refetch; 0 means only with the priority poll. */
  function statusRefetchMs(status: TrackStatus | null): number {
    if (status?.state === "COVERAGE_LOST") return COVERAGE_LOST_REFETCH_MS;
    if (status?.state === "LANDED_INFERRED" || status?.state === "LANDED_CONFIRMED") return LANDED_REFETCH_MS;
    return 0;
  }
  /** Keeps the status timer at `wantedMs`: restarts it when the interval changed, stops it at 0. */
  function scheduleStatusRefetch(icao24: string, wantedMs: number): void {
    if (statusTimer && statusTimerMs !== wantedMs) {
      clearInterval(statusTimer);
      statusTimer = null;
    }
    if (wantedMs && !statusTimer) {
      statusTimerMs = wantedMs;
      statusTimer = setInterval(() => refreshStatus(icao24), wantedMs);
    }
  }
  function applyStatus(icao24: string, status: TrackStatus | null): void {
    store.set("trackStatus", status);
    uncertaintyLayer.update(status);
    if (status?.estimate) moveSelectedToEstimate(icao24, status);
    onGateStatus(status);
    scheduleStatusRefetch(icao24, statusRefetchMs(status));
  }
  function refreshStatus(icao24: string): void {
    const seq = ++statusSeq;
    fetchFlightStatus(icao24).then((status) => {
      if (seq !== statusSeq || icao24 !== store.get("selectedId")) return; // superseded, or another plane is selected now
      applyStatus(icao24, status);
    });
  }

  function startPriorityPoll(icao24: string): void {
    let inFlight = false;
    function poll(): void {
      if (inFlight) return; // never overlap with a slow previous poll
      inFlight = true;
      refreshStatus(icao24);
      fetchFlightLive(icao24)
        .then((p) => {
          if (!p || p.icao24 !== store.get("selectedId")) return;
          const existing = positions.get(p.icao24);
          // A newer live push may have beaten this response; either way the
          // selection now has a server position from after it was made.
          const best = newerOf(existing, { ...p, asOf: Date.now() });
          positions.set(best.icao24, best);
          const prev = store.get("selectedPos");
          // A push moves the marker but carries no altitude, speed, climb or phase:
          // those come from this response even when the push's position wins.
          const { altitudeM, velocityMs, verticalRateMs, flightPhase } = p;
          store.set("selectedPos", { ...(prev?.icao24 === best.icao24 ? prev : {}), altitudeM, velocityMs, verticalRateMs, flightPhase, ...best });
          store.set("selectedPosFresh", true);
          appendTrail(best);
          renderAircraftLayer();
        })
        .catch(() => {})
        .finally(() => {
          inFlight = false;
        });
    }
    poll();
    priorityPollTimer = setInterval(poll, FETCH_INTERVAL_MS);
  }

  function stopNowMsTicker(): void {
    if (nowMsTimer) clearInterval(nowMsTimer);
    nowMsTimer = null;
  }
  function startNowMsTicker(): void {
    store.set("nowMs", Date.now());
    nowMsTimer = setInterval(() => store.set("nowMs", Date.now()), 1_000);
  }

  return {
    stop: () => {
      stopPriorityPoll();
      stopStatusPoll();
      stopNowMsTicker();
    },
    start: (icao24) => {
      startNowMsTicker();
      startPriorityPoll(icao24);
    },
  };
}
