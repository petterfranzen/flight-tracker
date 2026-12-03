import type { ExpressionSpecification, GeoJSONSource } from "maplibre-gl";
import type { FlightMap, MapHit, Point, RenderedPlane } from "./map";
import type { LiveMarker, SelectedPosition } from "../types/flight";
import { canvas, cssToken, drawLabel, measureLabel, serveImages, withAlpha, type DrawnImage, type LabelStyle } from "./glImages";
import { COMPACT_QUERY } from "../ui/a11y";
import { isSmallScreen } from "./screen";
import { perf } from "./perf";
import { glidedPoint, glidePending, glideRequested, recordFix, type Track } from "./glide";

// Planes are drawn by the map itself: a GeoJSON source and symbol layers,
// one feature per drawn plane, rotated to its heading on the GPU. Which
// planes are drawn (overlap hiding, the caps) is decided in main.ts
// (map/declutter.ts); this file draws exactly that set.

// The dart: authored pointing straight up (north) in a 24-unit box, so
// icon-rotate = heading with no correction term is correct by construction.
const PLANE_PATH = "M12 2 L19 20 L12 16 L5 20 Z";

// Plane icon box size (px) per zoom level, desktop. One number per zoom, so
// a size is easy to read and to tune; between levels the map interpolates
// (zoom is continuous). Overlapping planes are hidden (map/declutter.ts)
// rather than clustered, so icons are clearly bigger than the old 30-36 px
// dart. They grow gradually from the world view up to city zoom (z12) and
// then shrink over the airport zooms so that planes fit by their gates: z14
// shows a whole airport, and at z16 neighbouring stands (~43 m apart for
// narrow-bodies) are about 29 px apart at Heathrow's latitude, 36 px at
// Arlanda's.
const ICON_SIZE_BY_ZOOM: readonly number[] = [
  /* z0  */ 18, 18, 20,
  /* z3  */ 22, 25, 28, 30, 33, 37,
  /* z9  */ 40, 43, 46, 48,
  /* z13 */ 42,
  /* z14 */ 34,
  /* z15 */ 27,
  /* z16 */ 24,
  /* z17 */ 28,
  /* z18 */ 36,
];
// Phones get larger targets for a finger.
const MOBILE_FACTOR = 1.2;
// The selected plane stands out by size as well as colour.
const SELECTED_FACTOR = 1.25;

function levelSize(level: number, mobile: boolean, selected: boolean): number {
  const z = Math.max(0, Math.min(ICON_SIZE_BY_ZOOM.length - 1, level));
  return Math.max(16, Math.round(ICON_SIZE_BY_ZOOM[z] * (mobile ? MOBILE_FACTOR : 1) * (selected ? SELECTED_FACTOR : 1)));
}

/** A plane's icon box side at this (app, fractional) zoom, px: the per-level sizes, linear in between. */
export function planeIconSize(zoom: number, mobile: boolean, selected: boolean): number {
  const lo = Math.floor(zoom);
  const t = zoom - lo;
  return levelSize(lo, mobile, selected) * (1 - t) + levelSize(lo + 1, mobile, selected) * t;
}

/** The side of an unselected plane's icon box at this zoom, px (what overlap is measured against). */
export function planeBoxSize(zoom: number): number {
  return planeIconSize(zoom, isSmallScreen(), false);
}

// The plane images are drawn on a box of this many CSS px (at IMAGE_RATIO
// device px each) and scaled to the size above with icon-size.
const IMAGE_PX = 64;
const IMAGE_RATIO = 3;
// MapLibre's zoom is the app's minus one (512 px tiles; see map/map.ts).
const GL_ZOOM_OFFSET = 1;

/** `fn(size at each zoom level)` as a MapLibre zoom expression, interpolated between levels. */
function byZoom(fn: (size: number) => number | number[], mobile: boolean, selected: boolean): ExpressionSpecification {
  const stops: unknown[] = [];
  for (let z = 0; z < ICON_SIZE_BY_ZOOM.length; z++) {
    const v = fn(levelSize(z, mobile, selected));
    stops.push(z - GL_ZOOM_OFFSET, Array.isArray(v) ? ["literal", v] : v);
  }
  return ["interpolate", ["linear"], ["zoom"], ...stops] as unknown as ExpressionSpecification;
}

// Data-driven in form only (every feature's `scale` is absent: 1). A plain
// zoom expression is capped by MapLibre at its value one level above the
// tile's (what collision boxes are built for), which drew the planes that
// shrink past z14 a level early; a feature-and-zoom size is not capped.
const iconSize = (mobile: boolean, selected: boolean): ExpressionSpecification => {
  const expr = byZoom((size) => size / IMAGE_PX, mobile, selected) as unknown[];
  for (let i = 4; i < expr.length; i += 2) expr[i] = ["*", expr[i], ["coalesce", ["get", "scale"], 1]];
  return expr as ExpressionSpecification;
};
// The callsign chip starts 4 px right of the selected plane's box.
const labelTranslate = (mobile: boolean) => byZoom((size) => [size / 2 + 4, 0], mobile, true);

interface PlaneColors {
  marker: string;
  selected: string;
  watched: string;
  outline: string;
  shadow: string;
}

/**
 * The dart on a transparent IMAGE_PX box, as the DOM marker drew it: the
 * path fills 90% of the box, a dark outline and drop shadow keep it legible
 * over any basemap. An unknown heading (no rotation can say "unknown") is a
 * dashed outline instead of a filled dart.
 */
function drawPlane(fill: string, c: PlaneColors, unknownHeading: boolean): DrawnImage {
  const { ctx, done } = canvas(IMAGE_PX, IMAGE_PX, IMAGE_RATIO);
  const unit = (IMAGE_PX * 0.9) / 24;
  ctx.translate(IMAGE_PX * 0.05, IMAGE_PX * 0.05);
  ctx.scale(unit, unit);
  const path = new Path2D(PLANE_PATH);
  ctx.lineJoin = "round";
  ctx.lineWidth = 1;
  ctx.shadowColor = c.shadow;
  ctx.shadowOffsetY = 1.6 * IMAGE_RATIO;
  ctx.shadowBlur = 3 * IMAGE_RATIO;
  if (unknownHeading) {
    ctx.globalAlpha = 0.75;
    ctx.setLineDash([2, 2]);
    ctx.strokeStyle = c.marker;
    ctx.stroke(path);
  } else {
    ctx.fillStyle = fill;
    ctx.fill(path);
    ctx.shadowColor = "transparent";
    ctx.strokeStyle = c.outline;
    ctx.stroke(path);
  }
  return done();
}

/** The selected plane's halo: a soft disc behind it, unrotated. */
function drawHalo(color: string): DrawnImage {
  const { ctx, done } = canvas(IMAGE_PX, IMAGE_PX, IMAGE_RATIO);
  const r = IMAGE_PX / 2;
  // As the CSS radial-gradient(circle, c 0%, transparent 72%) clipped to the box's circle did.
  const g = ctx.createRadialGradient(r, r, 0, r, r, 0.72 * Math.SQRT2 * r);
  g.addColorStop(0, withAlpha(color, 0.55));
  g.addColorStop(1, withAlpha(color, 0));
  ctx.fillStyle = g;
  ctx.beginPath();
  ctx.arc(r, r, r, 0, 2 * Math.PI);
  ctx.fill();
  return done();
}

export const PLANES_SOURCE = "planes";
export const SELECTED_SOURCE = "plane-selected";
/** Bottom of the plane layers: anything drawn under the planes (the trail, airports) is added before it. */
export const PLANES_LAYER = "planes";
const ENTERING_LAYER = "planes-entering";
const HALO_LAYER = "plane-selected-halo";
const SELECTED_LAYER = "plane-selected";
const LABEL_LAYER = "plane-selected-label";
const LABEL_PREFIX = "plane-label:";

// A report older than 2 h (map/staleness.ts) is drawn at this opacity.
const DIMMED_OPACITY = 0.35;
// The selected plane's halo, as the reduced-motion look of the DOM marker's pulse.
const HALO_OPACITY = 0.6;

export interface PlaneLayerUpdate {
  /** Unselected aircraft to draw. */
  unselected: LiveMarker[];
  selectedPos: SelectedPosition | null;
  /** icao24s of unselected aircraft to draw dimmed (reports older than 2 h). Never applied to the selected one. */
  dimmed?: ReadonlySet<string>;
  /** icao24s of unselected aircraft that are a watched flight: drawn in the watched colour, above ordinary traffic. */
  watched?: ReadonlySet<string>;
}

export interface PlaneLayerHandle {
  update(params: PlaneLayerUpdate): void;
  destroy(): void;
}

// Most aircraft that may fade in together; a bigger batch appears at once.
const MAX_FADE_IN_BATCH = 40;
const FADE_IN_MS = 220;

// How often the glide re-sends the drawn planes while something is moving.
const GLIDE_TICK_MS = 100;

interface PlaneProps {
  id: string;
  cs: string;
  known: boolean;
  rot: number;
  dimmed: boolean;
  watched: boolean;
  entering: boolean;
  /** Draw order: dimmed ghosts under live traffic, a watched flight's plane above it. */
  sort: number;
}

const displayCallsign = (p: LiveMarker): string => p.callsign?.trim() || p.icao24.toUpperCase();

function props(p: LiveMarker, dimmed: boolean, entering: boolean, watched = false): PlaneProps {
  const known = p.headingDeg != null;
  return { id: p.icao24, cs: displayCallsign(p), known, rot: known ? (p.headingDeg as number) : 0, dimmed, watched, entering, sort: dimmed ? 0 : watched ? 2 : 1 };
}

function feature(p: LiveMarker, properties: object): GeoJSON.Feature<GeoJSON.Point> {
  return { type: "Feature", properties, geometry: { type: "Point", coordinates: [p.longitude, p.latitude] } };
}

type LatLon = { lat: number; lon: number };

/** Everything that decides how an unselected plane is drawn: a change in it is a reason to re-send the source. */
function drawKey(pos: LatLon, pr: PlaneProps): string {
  return `${pos.lat},${pos.lon},${pr.rot},${pr.known},${pr.cs},${pr.dimmed},${pr.watched}`;
}

function selectedDrawKey(p: SelectedPosition | null): string {
  return p ? `${p.icao24},${p.latitude},${p.longitude},${p.headingDeg},${displayCallsign(p)}` : "";
}

function sameMembers(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  return a.size === b.size && [...a].every((id) => b.has(id));
}

/**
 * The planes to draw in the entering (fading) layer. A new batch replaces
 * one still fading in (that one is shown in full); without a new batch the
 * current one carries on. A dimmed plane has an opacity of its own, so it
 * never fades.
 */
function nextEnteringSet(candidates: LiveMarker[], dimmed: ReadonlySet<string> | undefined): Set<string> {
  const next = new Set<string>();
  for (const p of candidates) {
    if (!dimmed?.has(p.icao24)) next.add(p.icao24);
  }
  return next;
}

interface UnselectedFeatures {
  features: GeoJSON.Feature[];
  keys: Map<string, string>;
  /** Some plane's draw key differs from `prevKeys`, or the number of planes does. */
  changed: boolean;
}

/** The unselected source's features, each at the point `place` gives it, and whether they differ from what `prevKeys` drew. */
function unselectedFeatures(
  { unselected, dimmed, watched }: PlaneLayerUpdate,
  entering: ReadonlySet<string>,
  prevKeys: ReadonlyMap<string, string>,
  place: (p: LiveMarker) => LatLon,
): UnselectedFeatures {
  const keys = new Map<string, string>();
  const features: GeoJSON.Feature[] = [];
  let changed = false;
  for (const p of unselected) {
    const pos = place(p);
    const pr = props(p, dimmed?.has(p.icao24) ?? false, entering.has(p.icao24), watched?.has(p.icao24) ?? false);
    const key = drawKey(pos, pr);
    keys.set(p.icao24, key);
    if (prevKeys.get(p.icao24) !== key) changed = true;
    features.push(feature({ ...p, latitude: pos.lat, longitude: pos.lon }, pr));
  }
  return { features, keys, changed: changed || keys.size !== prevKeys.size };
}

/** Everything drawn, by icao24; the selected plane wins over an unselected one of the same id. */
function drawnPlanes(unselected: LiveMarker[], selectedPos: SelectedPosition | null): Map<string, LiveMarker> {
  const drawn = new Map<string, LiveMarker>();
  for (const p of unselected) drawn.set(p.icao24, p);
  if (selectedPos) drawn.set(selectedPos.icao24, selectedPos);
  return drawn;
}

/** Forgets per-plane state of planes no longer drawn. */
function dropUndrawn(state: { keys(): Iterable<string>; delete(id: string): boolean }, drawn: ReadonlyMap<string, unknown>): void {
  for (const id of [...state.keys()]) {
    if (!drawn.has(id)) state.delete(id);
  }
}

function recordGlidePerf(ms: number): void {
  perf.glide.calls++;
  perf.glide.totalMs += ms;
  perf.glide.lastMs = ms;
  if (ms > perf.glide.maxMs) perf.glide.maxMs = ms;
}

/** The callsign chip's image for `text`. */
function drawCallsignChip(text: string, style: LabelStyle): DrawnImage {
  const { width, height } = measureLabel(text, style);
  const { ctx, done } = canvas(width, height, Math.max(2, window.devicePixelRatio || 1));
  drawLabel(ctx, text, style, { x: 0, y: 0 });
  return done();
}

/** The plane and halo images, drawn from the theme tokens, and the callsign chips (served on demand). */
function addPlaneImages(map: FlightMap): void {
  const gl = map.gl;
  const colors: PlaneColors = {
    marker: cssToken("--color-marker", "#3ce0ff"),
    selected: cssToken("--color-marker-selected", "#ffb63c"),
    watched: cssToken("--color-marker-watched", "#22d3a6"),
    outline: cssToken("--color-plane-outline", "rgba(0, 0, 0, 0.7)"),
    shadow: cssToken("--color-plane-shadow", "rgba(0, 0, 0, 0.6)"),
  };
  const add = (id: string, img: DrawnImage): void => {
    gl.addImage(id, img.data, { pixelRatio: img.pixelRatio });
  };
  add("plane", drawPlane(colors.marker, colors, false));
  add("plane-selected", drawPlane(colors.selected, colors, false));
  add("plane-unknown", drawPlane(colors.marker, colors, true));
  add("plane-watched", drawPlane(colors.watched, colors, false));
  add("plane-watched-unknown", drawPlane(colors.watched, colors, true));
  add("plane-halo", drawHalo(cssToken("--color-marker-halo", "#4db2ff")));

  const labelStyle: LabelStyle = {
    font: `700 11px ${cssToken("--font-data", "monospace")}`,
    color: colors.selected,
    background: cssToken("--color-label-bg", "rgba(5, 6, 8, 0.65)"),
    padX: 4,
    padY: 1,
    radius: 0,
    letterSpacing: "0.11px",
  };
  serveImages(map, LABEL_PREFIX, (text) => drawCallsignChip(text, labelStyle), labelStyle.font);
}

/** The layout shared by the plane layers: which dart image, rotated to the heading, at the zoom's size. */
function planeLayout(mobile: boolean, selected: boolean) {
  return {
    "icon-image": (selected
      ? ["case", ["get", "known"], "plane-selected", "plane-unknown"]
      : [
          "case",
          ["get", "known"],
          ["case", ["get", "watched"], "plane-watched", "plane"],
          ["case", ["get", "watched"], "plane-watched-unknown", "plane-unknown"],
        ]) as ExpressionSpecification,
    "icon-rotate": ["get", "rot"] as ExpressionSpecification,
    "icon-rotation-alignment": "map" as const,
    "icon-size": iconSize(mobile, selected),
    // Overlap is already decided (map/declutter.ts): draw every feature.
    "icon-allow-overlap": true,
    "icon-ignore-placement": true,
  };
}

/** The two plane sources and the five plane layers, bottom to top. */
function addPlaneLayers(gl: FlightMap["gl"], mobile: boolean, unselectedData: GeoJSON.Feature[], selectedData: GeoJSON.Feature[]): void {
  gl.addSource(PLANES_SOURCE, { type: "geojson", data: { type: "FeatureCollection", features: unselectedData } });
  gl.addSource(SELECTED_SOURCE, { type: "geojson", data: { type: "FeatureCollection", features: selectedData } });
  gl.addLayer({
    id: PLANES_LAYER,
    type: "symbol",
    source: PLANES_SOURCE,
    filter: ["!", ["get", "entering"]],
    layout: { ...planeLayout(mobile, false), "symbol-sort-key": ["get", "sort"] },
    paint: { "icon-opacity": ["case", ["get", "dimmed"], DIMMED_OPACITY, 1] },
  });
  // A small batch of new arrivals, faded in together (see fadeIn).
  gl.addLayer({ id: ENTERING_LAYER, type: "symbol", source: PLANES_SOURCE, filter: ["get", "entering"], layout: planeLayout(mobile, false), paint: { "icon-opacity": 1 } });
  gl.addLayer({
    id: HALO_LAYER,
    type: "symbol",
    source: SELECTED_SOURCE,
    layout: { "icon-image": "plane-halo", "icon-size": iconSize(mobile, true), "icon-allow-overlap": true, "icon-ignore-placement": true },
    paint: { "icon-opacity": HALO_OPACITY },
  });
  gl.addLayer({ id: SELECTED_LAYER, type: "symbol", source: SELECTED_SOURCE, layout: planeLayout(mobile, true) });
  gl.addLayer({
    id: LABEL_LAYER,
    type: "symbol",
    source: SELECTED_SOURCE,
    layout: {
      "icon-image": ["concat", LABEL_PREFIX, ["get", "cs"]],
      "icon-anchor": "left",
      "icon-allow-overlap": true,
      "icon-ignore-placement": true,
    },
    // A paint property, so the gap to the plane follows its size every frame of a zoom.
    paint: { "icon-translate": labelTranslate(mobile), "icon-translate-anchor": "viewport" },
  });
}

/** Lower priority wins outright (the selected plane is 0); within a priority the nearest wins. */
function beats(hit: MapHit, best: MapHit | null): boolean {
  if (!best || hit.priority < best.priority) return true;
  return hit.priority === best.priority && hit.distance < best.distance;
}

/**
 * Draws the planes main.ts picks: unselected ones in one source (re-sent
 * with setData only when something drawn changed, never per frame), the
 * selected one in its own, drawn on top with a halo and its callsign chip.
 * Clicks and hovers are hit-tested against what the map rendered.
 */
export function createPlaneLayer(map: FlightMap, onSelect: (p: LiveMarker) => void): PlaneLayerHandle {
  const gl = map.gl;
  let added = false;
  let destroyed = false;
  // Everything drawn (selected included), by icao24: what a click selects.
  // Holds the latest position, not the one a plane was first drawn with.
  const latest = new Map<string, LiveMarker>();
  // Drawn planes that arrived in a small batch and faded in.
  const fadedIn = new Set<string>();
  // When each drawn plane was last added to the drawn set (for tests).
  const drawnSince = new Map<string, number>();
  let entering = new Set<string>();
  let unselectedData: GeoJSON.Feature[] = [];
  let unselectedKey = new Map<string, string>();
  let selectedData: GeoJSON.Feature[] = [];
  let selectedKey = "";
  const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)");
  const mobileQuery = window.matchMedia(COMPACT_QUERY);

  // ---- glide between reports (map/glide.ts) ----
  // Off unless the URL asks for it. Per drawn aircraft: the last two reports,
  // and the point last sent to the map (the never-backwards floor). Only the
  // unselected planes glide; the selected one has its own estimate path.
  const glideEnabled = glideRequested(window.location.search);
  const glideTracks = new Map<string, Track>();
  const glideFloor = new Map<string, { lat: number; lon: number }>();
  let glideTimer: ReturnType<typeof setTimeout> | null = null;

  map.whenStyleReady(() => {
    if (added || destroyed) return;
    addPlaneImages(map);
    addPlaneLayers(gl, mobileQuery.matches, unselectedData, selectedData);
    added = true;
  });

  // A phone-width window (or a resize into one) gets the larger sizes.
  function applyScreenSize(): void {
    if (!added) return;
    const mobile = mobileQuery.matches;
    for (const id of [PLANES_LAYER, ENTERING_LAYER]) gl.setLayoutProperty(id, "icon-size", iconSize(mobile, false));
    for (const id of [HALO_LAYER, SELECTED_LAYER]) gl.setLayoutProperty(id, "icon-size", iconSize(mobile, true));
    gl.setPaintProperty(LABEL_LAYER, "icon-translate", labelTranslate(mobile));
  }
  mobileQuery.addEventListener("change", applyScreenSize);

  function setUnselected(features: GeoJSON.Feature[]): void {
    unselectedData = features;
    if (added) {
      perf.setData.planes++;
      (gl.getSource(PLANES_SOURCE) as GeoJSONSource).setData({ type: "FeatureCollection", features });
    }
  }

  // ---- fade-in ----
  // The entering layer's opacity runs 0 -> 1 once its features are on screen
  // (setData lands a frame or more later, in the worker), then the batch
  // joins the main layer. A few frames of setPaintProperty, never setData.
  let fadeFrame = 0;
  let fadeTimeout: ReturnType<typeof setTimeout> | null = null;
  function fadeIn(): void {
    stopFade();
    if (!added) return finishFade();
    gl.setPaintProperty(ENTERING_LAYER, "icon-opacity", 0);
    let start = 0;
    const waitUntil = performance.now() + 1_000;
    const step = (now: number): void => {
      if (!start) {
        if (gl.queryRenderedFeatures({ layers: [ENTERING_LAYER] }).length === 0 && now < waitUntil) {
          fadeFrame = requestAnimationFrame(step);
          return;
        }
        start = now;
      }
      const t = Math.min(1, (now - start) / FADE_IN_MS);
      gl.setPaintProperty(ENTERING_LAYER, "icon-opacity", t);
      if (t < 1) fadeFrame = requestAnimationFrame(step);
      else finishFade();
    };
    fadeFrame = requestAnimationFrame(step);
    // A hidden tab runs no frames: don't leave the batch transparent.
    fadeTimeout = setTimeout(finishFade, 1_000 + FADE_IN_MS + 500);
  }
  function stopFade(): void {
    if (fadeFrame) cancelAnimationFrame(fadeFrame);
    fadeFrame = 0;
    if (fadeTimeout) clearTimeout(fadeTimeout);
    fadeTimeout = null;
  }
  function finishFade(): void {
    stopFade();
    if (added) gl.setPaintProperty(ENTERING_LAYER, "icon-opacity", 1);
    if (entering.size === 0) return;
    entering = new Set();
    setUnselected(unselectedData.map((f) => ((f.properties as PlaneProps).entering ? { ...f, properties: { ...f.properties, entering: false } } : f)));
  }

  /**
   * Arrivals: not drawn last time (selected or not). A one-shot fade-in for
   * a few aircraft appearing; a zoom or a fetch that replaces most of the
   * view just appears. Returns the batch to fade in, or null for no fade.
   */
  function markArrivals(unselected: LiveMarker[]): LiveMarker[] | null {
    const arriving = unselected.filter((p) => !latest.has(p.icao24));
    const small = arriving.length > 0 && arriving.length <= MAX_FADE_IN_BATCH;
    const fade = small && !reducedMotion.matches;
    for (const p of arriving) {
      if (fade) fadedIn.add(p.icao24);
      else fadedIn.delete(p.icao24);
    }
    return fade ? arriving : null;
  }

  /**
   * Where a plane is drawn: its own report, or - with the glide on - a point
   * along the track its last two reports imply (never behind the last one
   * drawn). The fix is recorded here, on every update, so a report's move
   * is picked up whichever source delivered it.
   */
  function place(p: LiveMarker, glideNow: number): LatLon {
    const reported: LatLon = { lat: p.latitude, lon: p.longitude };
    if (!glideEnabled) return reported;
    const track = recordFix(glideTracks.get(p.icao24), p);
    glideTracks.set(p.icao24, track);
    const pos = glidedPoint(reported, track, glideNow, glideFloor.get(p.icao24) ?? null);
    glideFloor.set(p.icao24, pos);
    return pos;
  }

  /** Re-sends the unselected source only when a drawn plane or the entering set changed. */
  function updateUnselected(params: PlaneLayerUpdate, nextEntering: Set<string>): void {
    const glideNow = glideEnabled ? Date.now() : 0;
    const next = unselectedFeatures(params, nextEntering, unselectedKey, (p) => place(p, glideNow));
    const changed = next.changed || !sameMembers(nextEntering, entering);
    unselectedKey = next.keys;
    entering = nextEntering;
    if (changed) setUnselected(next.features);
  }

  function updateSelected(selectedPos: SelectedPosition | null): void {
    const sKey = selectedDrawKey(selectedPos);
    if (sKey === selectedKey) return;
    selectedKey = sKey;
    selectedData = selectedPos ? [feature(selectedPos, props(selectedPos, false, false))] : [];
    if (!added) return;
    perf.setData.selected++;
    (gl.getSource(SELECTED_SOURCE) as GeoJSONSource).setData({ type: "FeatureCollection", features: selectedData });
  }

  /** Brings the per-plane bookkeeping (latest, fadedIn, drawnSince, the glide state) in step with what is now drawn. */
  function rememberDrawn(unselected: LiveMarker[], selectedPos: SelectedPosition | null): void {
    const drawn = drawnPlanes(unselected, selectedPos);
    if (selectedPos && !latest.has(selectedPos.icao24)) fadedIn.delete(selectedPos.icao24);
    dropUndrawn(fadedIn, drawn);
    const now = performance.now();
    for (const id of drawn.keys()) {
      if (!latest.has(id)) drawnSince.set(id, now);
    }
    dropUndrawn(drawnSince, drawn);
    latest.clear();
    for (const [id, p] of drawn) latest.set(id, p);
    dropUndrawn(glideTracks, drawn);
    dropUndrawn(glideFloor, drawn);
  }

  function update(params: PlaneLayerUpdate): void {
    const { unselected, selectedPos, dimmed } = params;
    const fadeBatch = markArrivals(unselected);
    if (fadeBatch) stopFade();
    const nextEntering = nextEnteringSet(fadeBatch ?? unselected.filter((p) => entering.has(p.icao24)), dimmed);
    updateUnselected(params, nextEntering);
    updateSelected(selectedPos);
    rememberDrawn(unselected, selectedPos);
    if (fadeBatch && entering.size > 0) fadeIn();
    scheduleGlide();
  }

  // ---- glide ticker ----
  // Moves the planes already drawn along their tracks between reports: on a
  // timer, only the drawn set (the view plus its margin - never a plane the map
  // is not drawing), and only re-sending the source when a position actually
  // changed. It stops once every track is past its clamp and starts again on
  // the next update, so an idle map (no reports, nothing gliding) costs
  // nothing.
  function scheduleGlide(): void {
    const nothingToGlide = !glideEnabled || glideTracks.size === 0;
    if (nothingToGlide || glideTimer != null) return;
    glideTimer = setTimeout(glideTick, GLIDE_TICK_MS);
  }

  /** The feature moved along its track to `now`, or the same object when it has not moved. */
  function glidedFeature(f: GeoJSON.Feature, now: number): GeoJSON.Feature {
    const id = (f.properties as PlaneProps).id;
    const track = glideTracks.get(id);
    if (!track) return f;
    const [lon, lat] = (f.geometry as GeoJSON.Point).coordinates;
    const pos = glidedPoint({ lat, lon }, track, now, glideFloor.get(id) ?? null);
    if (pos.lat === lat && pos.lon === lon) return f;
    glideFloor.set(id, pos);
    return { ...f, geometry: { type: "Point", coordinates: [pos.lon, pos.lat] } };
  }

  /** Anything still inside its clamp window keeps the ticker alive. */
  function glidePendingAt(now: number): boolean {
    for (const track of glideTracks.values()) {
      if (glidePending(track, now)) return true;
    }
    return false;
  }

  function glideTick(): void {
    glideTimer = null;
    const stopped = destroyed || !added;
    if (!glideEnabled || stopped) return;
    const now = Date.now();
    const t0 = performance.now();
    const next = unselectedData.map((f) => glidedFeature(f, now));
    const ms = performance.now() - t0;
    if (next.some((f, i) => f !== unselectedData[i])) {
      recordGlidePerf(ms);
      setUnselected(next);
    }
    if (glidePendingAt(now)) scheduleGlide();
  }

  // ---- hit testing and the test hook ----
  const planeLayers = [SELECTED_LAYER, PLANES_LAYER, ENTERING_LAYER];

  /** A hit on plane `id` if `pt` is within `reach` px of where it is, on both axes. */
  function planeHit(id: string, pt: Point, reach: number, selected: boolean): MapHit | null {
    const p = latest.get(id);
    if (!p) return null;
    const at = map.project(p.latitude, p.longitude);
    const dx = Math.abs(at.x - pt.x);
    const dy = Math.abs(at.y - pt.y);
    if (dx > reach || dy > reach) return null;
    return { id: `plane:${id}`, priority: selected ? 0 : 1, distance: Math.hypot(dx, dy), activate: () => onSelect(latest.get(id) ?? p) };
  }

  /** The plane under `pt`: the selected one first, else the nearest. The whole icon box is the click target, as the DOM marker's was. */
  function hitTestPlanes(pt: Point): MapHit | null {
    if (!added) return null;
    const mobile = mobileQuery.matches;
    const zoom = map.getZoom();
    const half = planeIconSize(zoom, mobile, false) / 2;
    const halfSelected = planeIconSize(zoom, mobile, true) / 2;
    const box: [[number, number], [number, number]] = [
      [pt.x - halfSelected, pt.y - halfSelected],
      [pt.x + halfSelected, pt.y + halfSelected],
    ];
    let best: MapHit | null = null;
    for (const f of gl.queryRenderedFeatures(box, { layers: planeLayers })) {
      const selected = f.layer.id === SELECTED_LAYER;
      const hit = planeHit(f.properties.id as string, pt, selected ? halfSelected : half, selected);
      if (hit && beats(hit, best)) best = hit;
    }
    return best;
  }
  map.addHitTarget(hitTestPlanes);

  map.renderedPlanes = (): RenderedPlane[] => {
    if (!added) return [];
    const mobile = mobileQuery.matches;
    const zoom = map.getZoom();
    const out = new Map<string, RenderedPlane>();
    for (const f of gl.queryRenderedFeatures({ layers: planeLayers })) {
      const pr = f.properties as PlaneProps;
      const selected = f.layer.id === SELECTED_LAYER;
      if (out.has(pr.id) && !selected) continue;
      const [lon, lat] = (f.geometry as GeoJSON.Point).coordinates;
      const at = map.project(lat, lon);
      out.set(pr.id, {
        icao24: pr.id,
        callsign: pr.cs,
        lat,
        lon,
        x: at.x,
        y: at.y,
        size: planeIconSize(zoom, mobile, selected),
        selected,
        dimmed: !selected && pr.dimmed,
        watched: !selected && pr.watched,
        label: selected ? pr.cs : null,
        fadedIn: fadedIn.has(pr.id),
        drawnSince: drawnSince.get(pr.id) ?? 0,
      });
    }
    return Array.from(out.values());
  };

  function destroy(): void {
    destroyed = true;
    stopFade();
    if (glideTimer) clearTimeout(glideTimer);
    glideTimer = null;
    glideTracks.clear();
    glideFloor.clear();
    mobileQuery.removeEventListener("change", applyScreenSize);
    if (added && gl.getStyle()) {
      for (const id of [LABEL_LAYER, SELECTED_LAYER, HALO_LAYER, ENTERING_LAYER, PLANES_LAYER]) gl.removeLayer(id);
      gl.removeSource(PLANES_SOURCE);
      gl.removeSource(SELECTED_SOURCE);
    }
    added = false;
    latest.clear();
    map.renderedPlanes = () => [];
  }

  return { update, destroy };
}
