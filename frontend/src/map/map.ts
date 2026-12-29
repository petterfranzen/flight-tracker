import { LngLat, Map as MaplibreMap, MercatorCoordinate, type MapEventType } from "maplibre-gl";
import type { Bounds } from "../types/flight";
import { BASEMAP_SOURCE } from "../cyberpunkMapStyle";
import { basemapOptions, whenBasemapReady } from "./maplibreBasemap";
import { minZoomFor, WORLD_BOUNDS } from "./zoomLimits";
import { distanceM, geometryPoint } from "./gatePlacement";
import { gateFromIndex } from "./gateIndex";
import { beats } from "./hit";

// Zoom a selection's flyTo treats as "close enough" to stop zooming
// further in.
export const SELECTED_MIN_ZOOM = 10;

// Where the map starts when nothing better is known: London (see
// map/openingView.ts, which moves it to the visitor when it knows where that is).
export const DEFAULT_VIEW = { lat: 51.5, lon: -0.12, zoom: 6 };

// A selected aircraft that is on the ground and moving slower than this
// (taxiing, parked, pushing back — not a landing roll) gets a much closer
// zoom, so it is visible against the airport layout.
export const GROUND_MAX_SPEED_MS = 15;
export const GROUND_SELECTED_ZOOM = 16;

export function isTaxiing(onGround: boolean | null | undefined, velocityMs: number | null | undefined): boolean {
  return onGround === true && (velocityMs == null || velocityMs < GROUND_MAX_SPEED_MS);
}

/**
 * App zoom units. Everything outside this file (the backend's zoom/gridDeg,
 * CLUSTER_FETCH_MAX_ZOOM, icon sizes, zoomLimits.ts, the view caches, the
 * tests) speaks the zoom of 256 px tiles, which is what the map used before
 * MapLibre. MapLibre's tiles are 512 px, so the same view is one level lower
 * there. FlightMap converts at its edge; nothing else touches the GL map's zoom.
 */
const ZOOM_OFFSET = 1;
const toGl = (zoom: number): number => zoom - ZOOM_OFFSET;
const fromGl = (zoom: number): number => zoom + ZOOM_OFFSET;
const TILE_PX = 256;

/**
 * Whether the user has asked for reduced motion. Every camera move below is
 * an animation (easeTo/flyTo/panTo); with this set each becomes an instant
 * jump to the same final camera, so a selection or a zoom still lands where
 * it should but nothing slides across the screen. Read per call, so a change
 * to the OS setting takes effect on the next move.
 */
function reducedMotion(): boolean {
  return typeof window !== "undefined" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

/** The app's furthest zoom-in (the old raster layer's maxZoom). */
export const MAX_ZOOM = 18;
/** The app's furthest zoom-out on any screen; raised to fit the screen (see fitMinZoom). */
const MIN_ZOOM_FLOOR = 2;

// One 100 px mouse-wheel notch zooms about half a level: MapLibre's
// 2 / (1 + e^(-100 * rate)) scale per notch is sqrt(2) at this rate. Its
// default (1/450) is about 0.15 of a level, which made a wheel feel dead.
// The touchpad rate (small, frequent deltas) stays MapLibre's.
const WHEEL_ZOOM_RATE = 1 / 113.5;

export interface Point {
  x: number;
  y: number;
}

export interface LatLon {
  lat: number;
  lon: number;
}

interface TileId {
  z: number;
  x: number;
  y: number;
}

export type MapEvent = keyof MapEventType;

/** Something clickable drawn in the map's own layers (a plane, an airport) under a pointer. */
export interface MapHit {
  /** What it is, e.g. "plane:4aad15" or "airport:ARN" (for tests and debugging). */
  id: string;
  /** Lower wins outright (the selected plane is 0); within a priority the nearest wins. */
  priority: number;
  /** From the pointer to the target's anchor, px. */
  distance: number;
  activate(): void;
}

type GateFeature = ReturnType<MaplibreMap["querySourceFeatures"]>[number];

/** Of the basemap gate points whose ref is `want` (trimmed, upper-case), the one nearest `near`. */
function nearestGate(features: GateFeature[], want: string, near: LatLon): LatLon | null {
  let best: { p: LatLon; d: number } | null = null;
  for (const f of features) {
    if (String(f.properties?.ref ?? "").trim().toUpperCase() !== want) continue;
    const p = geometryPoint(f.geometry);
    if (!p) continue;
    const d = distanceM(near, p);
    if (!best || d < best.d) best = { p, d };
  }
  return best ? best.p : null;
}

/** A plane the plane layers drew (map/planes.ts), for tests. Pixels are container pixels. */
export interface RenderedPlane {
  icao24: string;
  callsign: string;
  lat: number;
  lon: number;
  x: number;
  y: number;
  /** Side of its icon box as drawn at the current zoom, px. */
  size: number;
  selected: boolean;
  dimmed: boolean;
  /** A watched flight's plane: drawn distinct from ordinary traffic and exempt from declutter and the cap. */
  watched: boolean;
  /** The callsign chip shown next to it (the selected plane only), else null. */
  label: string | null;
  /** It faded in when it arrived (a small batch), rather than just appearing. */
  fadedIn: boolean;
  /** performance.now() when it was last added to the drawn set: unchanged while it stays drawn. */
  drawnSince: number;
}

/** The "you are here" dot the user-location layer drew (map/userLocation.ts), for tests. */
export interface RenderedUserLocation {
  lat: number;
  lon: number;
  x: number;
  y: number;
  /** Drawn as an old position. */
  old: boolean;
}

/** An airport the airport layer drew (ui/defaultAirports.ts), for tests. */
export interface RenderedAirport {
  code: string;
  lat: number;
  lon: number;
  x: number;
  y: number;
}

/** The selected aircraft's trail as it was split for drawing (map/route.ts), for tests. */
export interface RenderedRoute {
  /** Solid runs, each [lat, lon] per vertex, splined. */
  trail: [number, number][][];
  /** Dashed connectors across data gaps, each its two real endpoints. */
  gaps: [number, number][][];
}

/** A watched, not-yet-airborne flight's origin airport, drawn by ui/watchedAirports.ts: its departure point with the scheduled/estimated time. */
export interface RenderedWatchedAirport {
  /** Origin IATA code. */
  code: string;
  flightNumber: string;
  lat: number;
  lon: number;
  x: number;
  y: number;
}

/** How near its aim a flight has landed: canvas sizes are whole pixels, so half a pixel is lost to rounding. */
const LANDED_PX = 2;

/**
 * The one MapLibre map, in app units: zoom as above, positions as
 * [lat, lon] / {lat, lon}, pixels relative to the map container. Tests reach
 * it as `._flightMap` on the container (see tests/helpers.ts).
 */
export class FlightMap {
  readonly gl: MaplibreMap;
  private styleReady = false;
  private styleQueue: (() => void)[] = [];
  /** Basemap tiles that failed to load, by z/x/y, until they are asked for again. */
  private failedTiles = new Map<string, TileId>();
  private hitTargets: ((p: Point) => MapHit | null)[] = [];
  /** The latest flyTo, and the map's size when it took off; null once any move has ended. */
  private readonly flyToListeners: (() => void)[] = [];
  private flight: { at: [number, number]; zoom: number; size: Point } | null = null;

  /** Test hook (tests/helpers.ts renderedPlanes): every plane drawn in view. Set by map/planes.ts. */
  renderedPlanes: () => RenderedPlane[] = () => [];
  /** Test hook: every airport drawn in view. Set by ui/defaultAirports.ts. */
  renderedAirports: () => RenderedAirport[] = () => [];
  /** Test hook: the trail's solid runs and gap segments. Set by map/route.ts. */
  renderedRoute: () => RenderedRoute = () => ({ trail: [], gaps: [] });
  /** Test hook: every watched origin airport drawn in view. Set by ui/watchedAirports.ts. */
  renderedWatchedAirports: () => RenderedWatchedAirport[] = () => [];
  /** Test hook: the user's own location dot drawn in view, or null. Set by map/userLocation.ts. */
  renderedUserLocation: () => RenderedUserLocation | null = () => null;

  /**
   * Test hook (tests/helpers.ts declutterSpacing): the values `main.ts`'s
   * renderAircraftLayer last passed to the declutter picker (map/declutter.ts)
   * — the overlap box and the memory key — plus the widening (`memory.spacing`)
   * that render left in force. `null` until the first render.
   */
  declutterSpacing: { box: number; key: string; spacing: number } | null = null;

  constructor(gl: MaplibreMap) {
    this.gl = gl;
    gl.once("style.load", () => {
      this.styleReady = true;
      for (const fn of this.styleQueue.splice(0)) fn();
    });
    gl.on("error", (e) => {
      console.error(e.error); // what MapLibre does when nobody listens
      const { sourceId, tile } = e as { sourceId?: string; tile?: { tileID: { canonical: TileId } } };
      if (sourceId !== BASEMAP_SOURCE || !tile) return;
      const { z, x, y } = tile.tileID.canonical;
      this.failedTiles.set(`${z}/${x}/${y}`, { z, x, y });
    });
    // First of the moveend listeners, so the rest see the map still moving and wait.
    gl.on("moveend", () => this.centreLanding());
    // Planes and airports are drawn by the map itself, so clicks and hovers
    // are hit-tested here (MapLibre fires no click after a drag).
    gl.on("click", (e) => this.hitAt(e.point)?.activate());
    let hoverFrame = 0;
    let hoverAt: Point = { x: 0, y: 0 };
    gl.on("mousemove", (e) => {
      hoverAt = e.point;
      if (hoverFrame) return;
      hoverFrame = requestAnimationFrame(() => {
        hoverFrame = 0;
        gl.getCanvas().style.cursor = this.hitAt(hoverAt) ? "pointer" : "";
      });
    });
    // The cursor above is on the canvas, which overrides the grab/grabbing
    // cursor MapLibre puts on the container around it: drop it while the map
    // is moving (the next mousemove sets it again).
    gl.on("movestart", () => {
      gl.getCanvas().style.cursor = "";
    });
  }

  /** Registers a hit test for something the map draws (see MapHit). */
  addHitTarget(fn: (p: Point) => MapHit | null): void {
    this.hitTargets.push(fn);
  }

  /** What a click at this container pixel would select, if anything. */
  hitAt(p: Point): MapHit | null {
    let best: MapHit | null = null;
    for (const target of this.hitTargets) {
      const hit = target(p);
      if (hit && beats(hit, best)) best = hit;
    }
    return best;
  }

  /** Runs `fn` once the style can take sources and layers (at once if it already can). */
  whenStyleReady(fn: () => void): void {
    if (this.styleReady) fn();
    else this.styleQueue.push(fn);
  }

  /**
   * Asks again for the basemap tiles that failed: MapLibre never does by itself.
   * They must be named. Refreshing the whole source leaves a failed tile
   * "loading" for good, waiting for a request that has already ended.
   */
  retryFailedTiles(): void {
    const tiles = [...this.failedTiles.values()];
    this.failedTiles.clear();
    if (tiles.length > 0) this.gl.refreshTiles(BASEMAP_SOURCE, tiles);
  }

  getContainer(): HTMLElement {
    return this.gl.getContainer();
  }

  getZoom(): number {
    return fromGl(this.gl.getZoom());
  }

  getMinZoom(): number {
    return fromGl(this.gl.getMinZoom());
  }

  setMinZoom(zoom: number): void {
    this.gl.setMinZoom(toGl(zoom));
  }

  getMaxZoom(): number {
    return fromGl(this.gl.getMaxZoom());
  }

  getCenter(): LatLon {
    const c = this.gl.getCenter();
    return { lat: c.lat, lon: c.lng };
  }

  /** The size the map last measured its container at, px. */
  getSize(): Point {
    const canvas = this.gl.getCanvas();
    return { x: canvas.clientWidth, y: canvas.clientHeight };
  }

  getBounds(): Bounds {
    const b = this.gl.getBounds();
    return {
      latMin: Math.max(-90, b.getSouth()),
      latMax: Math.min(90, b.getNorth()),
      lonMin: Math.max(-180, b.getWest()),
      lonMax: Math.min(180, b.getEast()),
    };
  }

  contains(lat: number, lon: number): boolean {
    const b = this.getBounds();
    return lat >= b.latMin && lat <= b.latMax && lon >= b.lonMin && lon <= b.lonMax;
  }

  /** Container pixel of a position. */
  project(lat: number, lon: number): Point {
    const p = this.gl.project([lon, lat]);
    return { x: p.x, y: p.y };
  }

  unproject(x: number, y: number): LatLon {
    const ll = this.gl.unproject([x, y]);
    return { lat: ll.lat, lon: ll.lng };
  }

  /** The bounds this view (same centre and size) would have at another zoom. */
  boundsAt(zoom: number): Bounds {
    const c = this.gl.getCenter();
    const size = this.getSize();
    const mid = MercatorCoordinate.fromLngLat(c);
    const world = TILE_PX * Math.pow(2, zoom);
    const dx = size.x / 2 / world;
    const dy = size.y / 2 / world;
    const sw = new MercatorCoordinate(mid.x - dx, mid.y + dy).toLngLat();
    const ne = new MercatorCoordinate(mid.x + dx, mid.y - dy).toLngLat();
    return { latMin: Math.max(-90, sw.lat), latMax: Math.min(90, ne.lat), lonMin: Math.max(-180, sw.lng), lonMax: Math.min(180, ne.lng) };
  }

  /** Ground distance one container pixel covers at the centre, metres. */
  metersPerPixel(samplePx = 200): number {
    const { x, y } = this.getSize();
    const a = this.gl.unproject([x / 2, y / 2]);
    const b = this.gl.unproject([x / 2 + samplePx, y / 2]);
    return new LngLat(a.lng, a.lat).distanceTo(b) / samplePx;
  }

  /** Moves the view. Instant unless `animate` (a short ease). */
  setView([lat, lon]: [number, number], zoom: number, opts: { animate?: boolean } = {}): void {
    const camera = { center: [lon, lat] as [number, number], zoom: toGl(zoom) };
    if (opts.animate && !reducedMotion()) this.gl.easeTo({ ...camera, duration: 250 });
    else this.gl.jumpTo(camera);
  }

  /** Zooms about the centre. Animated unless `animate: false`, like a button zoom. */
  setZoom(zoom: number, opts: { animate?: boolean } = {}): void {
    if (opts.animate === false || reducedMotion()) this.gl.jumpTo({ zoom: toGl(zoom) });
    else this.gl.easeTo({ zoom: toGl(zoom), duration: 250 });
  }

  flyTo([lat, lon]: [number, number], zoom: number, durationMs: number): void {
    for (const fn of this.flyToListeners) fn();
    // Reduced motion: no flight, the same camera in one jump.
    if (reducedMotion()) {
      this.gl.jumpTo({ center: [lon, lat], zoom: toGl(zoom) });
      return;
    }
    const size = this.getSize();
    this.gl.flyTo({ center: [lon, lat], zoom: toGl(zoom), duration: durationMs });
    // After the call: it ends any move under way, and that moveend clears this.
    this.flight = { at: [lat, lon], zoom, size };
  }

  /**
   * MapLibre's flyTo aims at the middle the map had when it took off, so a sheet
   * that grows during the flight leaves the target half that growth off centre.
   * Once it has landed there, glide the rest. The flight itself is left alone:
   * ending it early would tell every moveend listener that the map had settled.
   */
  private centreLanding(): void {
    const flight = this.flight;
    this.flight = null;
    if (!flight || Math.abs(this.getZoom() - flight.zoom) > 1e-6) return;
    const now = this.getSize();
    if (now.x === flight.size.x && now.y === flight.size.y) return;
    // Anywhere but the old middle: something else moved the map, and that wins.
    const target = this.project(...flight.at);
    if (Math.hypot(target.x - flight.size.x / 2, target.y - flight.size.y / 2) > LANDED_PX) return;
    this.panTo(flight.at, 200);
  }

  panTo([lat, lon]: [number, number], durationMs: number): void {
    if (reducedMotion()) this.gl.jumpTo({ center: [lon, lat] });
    else this.gl.panTo([lon, lat], { duration: durationMs });
  }

  isMoving(): boolean {
    return this.gl.isMoving();
  }

  /**
   * Calls `fn` when the user starts moving the map (drag, wheel, pinch, keys, buttons):
   * MapLibre marks those moves with the DOM event that caused them. Camera moves the app
   * makes itself (flyTo, jumpTo) carry none and do not count.
   */
  onUserMoveStart(fn: () => void): void {
    this.gl.on("movestart", (e) => {
      if ((e as { originalEvent?: unknown }).originalEvent) fn();
    });
  }

  /** Calls `fn` when the app takes the map somewhere: to a chosen plane, airport or gate. */
  onFlyTo(fn: () => void): void {
    this.flyToListeners.push(fn);
  }

  /**
   * The coordinate of gate `ref` at airport `icao`, or null.
   *
   * The static OSM index (gateIndex.ts) answers at any zoom and needs no tile,
   * so a gate resolves even when the view is zoomed out; it holds several
   * coordinates per ref and answers with the one nearest `near`. Until its
   * chunk has loaded, and when it does not carry the ref, the basemap's own
   * `aeroway` gate points are searched as a fallback (nearest `near`): those
   * ship only in the zoom-14 tiles, so that path needs the view at the airport
   * (app zoom 15+) and callers retry on `sourcedata`.
   */
  findGate(ref: string, near: LatLon, icao?: string | null): LatLon | null {
    const indexed = gateFromIndex(icao, ref, near);
    if (indexed) return indexed;
    const features = this.basemapGates();
    return features ? nearestGate(features, ref.trim().toUpperCase(), near) : null;
  }

  /** The basemap's own `aeroway` gate points in the loaded tiles, or null while there is no source to ask. */
  private basemapGates(): GateFeature[] | null {
    try {
      if (!this.gl.getSource(BASEMAP_SOURCE)) return null;
      return this.gl.querySourceFeatures(BASEMAP_SOURCE, { sourceLayer: "aeroway", filter: ["==", ["get", "class"], "gate"] });
    } catch {
      return null; // the source is mid-update; the next sourcedata asks again
    }
  }

  /** Re-reads the container's size, if it changed since the map last measured it. */
  resize(): void {
    const el = this.getContainer();
    const size = this.getSize();
    if (el.clientWidth !== size.x || el.clientHeight !== size.y) this.gl.resize();
  }

  on(type: MapEvent, fn: () => void): void {
    this.gl.on(type, fn);
  }

  off(type: MapEvent, fn: () => void): void {
    this.gl.off(type, fn);
  }
}

export function boundsFromMap(map: FlightMap): Bounds {
  return map.getBounds();
}

export interface MapController {
  map: FlightMap;
  destroy(): void;
}

// What createMap throws when the browser gives the map no WebGL2 context: no
// usable GPU, a blocklisted one, or hardware acceleration turned off (main.ts
// shows ui/webglNotice.ts instead of the app).
export { GPUInitializationError } from "maplibre-gl";

/**
 * Creates the map: one MapLibre map rendering the cyberpunk basemap, with
 * wheel, touchpad and pinch zoom handled by MapLibre itself (continuous,
 * fractional zoom; see WHEEL_ZOOM_RATE). Viewport reporting (every
 * `moveend`, which MapLibre fires once per gesture) is wired here since it's
 * a property of the map itself, not any one UI module.
 */
export function createMap(
  container: HTMLElement,
  onViewportChange: (bounds: Bounds, zoom: number) => void,
  // false while the basemap is still loading its first view, true once it's
  // drawn (or the cap ran out) — the boot screen waits on it. See
  // whenBasemapReady in maplibreBasemap.ts.
  onBasemapReady: (ready: boolean) => void = () => {},
): MapController {
  // Must be on the element *before* the map is constructed: .map-container
  // is what gives it height:100%, and MapLibre sizes its canvas from the
  // container during construction.
  container.classList.add("map-container");
  const [[south, west], [north, east]] = WORLD_BOUNDS;
  const gl = new MaplibreMap({
    ...basemapOptions(),
    container,
    center: [DEFAULT_VIEW.lon, DEFAULT_VIEW.lat],
    zoom: toGl(DEFAULT_VIEW.zoom),
    // minZoom starts at the floor and is raised to fit the screen as soon as
    // it is measured (see fitMinZoom).
    minZoom: toGl(MIN_ZOOM_FLOOR),
    maxZoom: toGl(MAX_ZOOM),
    // One world, never repeated beside itself, and panning stops at its edge.
    // The longitudes are pulled in a hair: at exactly ±180 MapLibre wraps the
    // east edge onto the west one, reads the world as 0 px wide and zooms to
    // infinity (its own default range without maxBounds does the same).
    renderWorldCopies: false,
    maxBounds: [
      [west + 1e-9, south],
      [east - 1e-9, north],
    ],
    // North up, always: no rotation or tilt from any gesture.
    dragRotate: false,
    pitchWithRotate: false,
    touchPitch: false,
  });
  gl.touchZoomRotate.disableRotation();
  gl.keyboard.disableRotation();
  gl.scrollZoom.setWheelZoomRate(WHEEL_ZOOM_RATE);

  const map = new FlightMap(gl);
  container.setAttribute("aria-label", "Live aircraft map");
  // Test-only hook (see tests/helpers.ts withMap): the adapter, stashed on its
  // own container element — the smallest surface that still keeps this out
  // of any real application code path.
  (container as unknown as { _flightMap: FlightMap })._flightMap = map;

  let destroyed = false;
  onBasemapReady(false);
  whenBasemapReady(gl)
    .catch(() => {})
    .finally(() => {
      if (!destroyed) onBasemapReady(true);
    });

  // Reports on every `moveend`. The *initial* report (equivalent to the
  // original ViewportReporter's own mount-time call) is deliberately not
  // fired here — main.ts triggers it explicitly once every layer that a
  // report can cascade into (markers, route) has been created, avoiding
  // an initialization-order hazard where the very first viewport report
  // could otherwise fire before those exist.
  function report(): void {
    onViewportChange(map.getBounds(), map.getZoom());
  }
  gl.on("moveend", report);

  // A screen wider (or taller) than one world would show the world repeating
  // beside itself, so zooming out stops where one world just fills the screen.
  function fitMinZoom(): void {
    const { x, y } = map.getSize();
    if (x === 0 || y === 0) return; // not laid out yet; the next remeasure fixes it
    const min = minZoomFor(x, y);
    if (min !== map.getMinZoom()) map.setMinZoom(min);
  }
  fitMinZoom();
  gl.on("resize", fitMinZoom);

  // MapLibre watches its container with a ResizeObserver of its own. A phone
  // also changes what is visible with no layout change to watch (the visual
  // viewport, a page restored from the back/forward cache), so re-measure on
  // those too; resize() is a no-op when nothing changed.
  const remeasure = (): void => map.resize();
  window.visualViewport?.addEventListener("resize", remeasure);
  window.addEventListener("pageshow", remeasure);

  function destroy(): void {
    destroyed = true;
    gl.off("moveend", report);
    gl.off("resize", fitMinZoom);
    window.visualViewport?.removeEventListener("resize", remeasure);
    window.removeEventListener("pageshow", remeasure);
    gl.remove();
  }

  return { map, destroy };
}

export interface FollowSelectedUpdate {
  selectedId: string | null;
  /** icao24 the lat/lon below belong to — can briefly differ from selectedId mid-switch. */
  positionId: string | null;
  /** lat/lon came from the server after this selection was made (see AppState.selectedPosFresh). */
  positionFresh: boolean;
  lat: number | null;
  lon: number | null;
  /** From the full position (absent on a marker-only selection that hasn't been refreshed yet). */
  onGround?: boolean | null;
  velocityMs?: number | null;
  /** Mobile bottom-sheet collapsed/expanded state — irrelevant on desktop. */
  sheetExpanded: boolean;
  /** Bumped by the details panel's "Focus Plane" button. */
  focusRequest: number;
}

export interface FollowSelectedHandle {
  update(params: FollowSelectedUpdate): void;
  destroy(): void;
}

/**
 * The selected plane's lat/lon, or nulls mid-switch. Switching from aircraft
 * A to B updates selectedId and selectedPos one after the other, so for a
 * moment selectedId is B while lat/lon are still A's. Treating that as "B's
 * position" flew the map to A and marked B as already centred, so B's real
 * position was then ignored.
 */
function selectedLatLon({ selectedId, positionId, lat, lon }: FollowSelectedUpdate): [number | null, number | null] {
  if (selectedId != null && positionId !== selectedId) return [null, null];
  return [lat, lon];
}

/**
 * Keeps the map framed on the selected aircraft — flyTo on a genuinely new
 * selection or an explicit Focus-Plane click, panTo (no zoom change) when
 * the mobile sheet's own height just changed, and deliberately nothing on
 * an ordinary position tick (panning away to look at other traffic no
 * longer gets yanked back — see onOffScreenChange, the "Focus Plane"
 * button's own data source, for the replacement).
 */
export function createFollowSelected(map: FlightMap, onOffScreenChange: (offScreen: boolean) => void): FollowSelectedHandle {
  let lastCenteredId: string | null = null;
  let lastFocusRequest = 0;
  let lastSheetExpanded = false;
  let currentLat: number | null = null;
  let currentLon: number | null = null;

  function checkOffScreen(): void {
    onOffScreenChange(currentLat != null && currentLon != null && !map.contains(currentLat, currentLon));
  }
  map.on("moveend", checkOffScreen);

  function update(params: FollowSelectedUpdate): void {
    const { selectedId } = params;
    [currentLat, currentLon] = selectedLatLon(params);
    // The mobile sheet just mounted, changed height or unmounted: the map
    // has to know its new size *now*, before centring within it, not when
    // its own ResizeObserver gets round to it. A no-op when the size hasn't
    // changed, so unconditional here is fine.
    map.resize();

    if (selectedId == null) {
      lastCenteredId = null;
      onOffScreenChange(false);
      return;
    }
    if (currentLat == null || currentLon == null) return;
    if (!readyToFrame(params)) return;
    reframe(params, [currentLat, currentLon]);
    checkOffScreen();
  }

  /**
   * A new selection waits for a fresh position before flying: the one it
   * was selected with may be a list entry from many seconds ago.
   */
  function readyToFrame({ selectedId, positionFresh }: FollowSelectedUpdate): boolean {
    return lastCenteredId === selectedId || positionFresh;
  }

  /** flyTo on a new selection or a Focus-Plane click, panTo on a sheet toggle, and nothing on an ordinary position tick. */
  function reframe({ selectedId, onGround, velocityMs, sheetExpanded, focusRequest }: FollowSelectedUpdate, at: [number, number]): void {
    const isNewSelection = lastCenteredId !== selectedId;
    const isFocusRequest = !isNewSelection && focusRequest !== lastFocusRequest;
    const isSheetToggle = !isNewSelection && !isFocusRequest && sheetExpanded !== lastSheetExpanded;
    lastCenteredId = selectedId;
    lastFocusRequest = focusRequest;
    lastSheetExpanded = sheetExpanded;

    if (isNewSelection || isFocusRequest) {
      const minZoom = isTaxiing(onGround, velocityMs) ? GROUND_SELECTED_ZOOM : SELECTED_MIN_ZOOM;
      map.flyTo(at, Math.max(map.getZoom(), minZoom), 800);
    } else if (isSheetToggle) {
      map.panTo(at, 500);
    }
    // Deliberately no else branch: an ordinary position tick does not
    // recenter the map.
  }

  function destroy(): void {
    map.off("moveend", checkOffScreen);
  }

  return { update, destroy };
}
