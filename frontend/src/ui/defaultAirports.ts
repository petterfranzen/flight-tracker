import type { ExpressionSpecification } from "maplibre-gl";
import type { FlightMap, MapHit, Point, RenderedAirport } from "../map/map";
import { AIRPORTS } from "../worldMapData";
import type { AirportSelection } from "../types/flight";
import { isPhone } from "./a11y";
import { canvas, cssToken, drawLabel, measureLabel, serveImages, type LabelStyle } from "../map/glImages";
import { PLANES_LAYER } from "../map/planes";
import { ROUTE_BOTTOM_LAYER_ID, ROUTE_LAYER_ID } from "../map/route";

/**
 * How far down Natural Earth's significance ranking to draw, per zoom
 * level: index is the zoom, value is the highest `rank` still shown (lower
 * rank = more significant). Zooms past the end of the array show
 * everything. See DefaultAirports.tsx's original comment for the
 * per-zoom counts this produces worldwide.
 */
const MAX_RANK_BY_ZOOM = [2, 2, 2, 2, 3, 4, 6, 7, 8];

const SOURCE = "airports";
const LAYER = "airports";
const IMAGE_PREFIX = "airport:";
// The dot's box, and how far a click may land from its centre and still hit it, px.
const DOT_PX = 10;
const DOT_BOX_PX = 12;
const HIT_PX = DOT_BOX_PX / 2 + 1;
// The code chip starts this far right of the dot's centre.
const LABEL_LEFT_PX = DOT_BOX_PX / 2 + 4;
// On a phone an airport is at least this wide and high to the finger.
const TOUCH_PX = 44;

/** A part of an airport under a click: its place among the airports there, and among everything else (map/hit.ts). */
interface AirportPart {
  /** Lower wins over the other airports: where they are close, one's code can lie over another's dot. */
  rank: number;
  /**
   * Against the planes (0 selected, 1 otherwise): a tap on the code always means
   * the airport, the dot competes by distance, and the finger's margin around
   * both never takes a plane's tap.
   */
  priority: number;
}
const DOT: AirportPart = { rank: 0, priority: 1 };
const LABEL: AirportPart = { rank: 1, priority: -1 };
const MARGIN: AirportPart = { rank: 2, priority: 2 };

// The rank filter, in MapLibre zoom (the app's minus one, see map/map.ts):
// at app zoom level L (floored) airports up to MAX_RANK_BY_ZOOM[L] are drawn.
function rankFilter(): ExpressionSpecification {
  const step: unknown[] = ["step", ["zoom"], MAX_RANK_BY_ZOOM[1]];
  for (let level = 2; level <= MAX_RANK_BY_ZOOM.length; level++) step.push(level - 1, MAX_RANK_BY_ZOOM[level] ?? 99);
  return ["<=", ["get", "rank"], step] as unknown as ExpressionSpecification;
}

/**
 * Every airport on the map: a dot plus its IATA code, clickable to open the
 * airport dossier. Loaded lazily (see main.ts) so worldMapData.ts's ~160KB
 * stays out of the main bundle.
 *
 * Drawn by the map itself, in one symbol layer under the trail and the
 * planes (so an airport's code never covers the selected plane). Each
 * airport's dot and code chip is one image, drawn on demand from the theme's
 * airport tokens. The rank rule is a zoom filter on the layer; the map only
 * draws the tiles in view.
 */
export function mount(map: FlightMap, onAirportSelect: (ap: AirportSelection) => void): () => void {
  const gl = map.gl;
  let added = false;
  let destroyed = false;

  map.whenStyleReady(() => {
    if (destroyed) return;
    serveAirportImages(map);
    addAirportLayer(map);
    added = true;
  });

  const rendered: RenderedQuery = (box) => (added ? gl.queryRenderedFeatures(box ?? undefined, { layers: [LAYER] }) : []);

  map.addHitTarget((pt: Point): MapHit | null => airportHit(map, rendered, pt, onAirportSelect));
  map.renderedAirports = (): RenderedAirport[] => renderedAirports(map, rendered);

  return () => {
    destroyed = true;
    if (added && gl.getStyle()) {
      gl.removeLayer(LAYER);
      gl.removeSource(SOURCE);
    }
    added = false;
    map.renderedAirports = () => [];
  };
}

/** The airport layer's rendered features, in `box` or everywhere; none until the layer is added. */
type RenderedQuery = (box?: [[number, number], [number, number]]) => ReturnType<FlightMap["gl"]["queryRenderedFeatures"]>;

function labelStyle(): LabelStyle {
  return {
    font: `700 10px ${cssToken("--font-data", "monospace")}`,
    color: cssToken("--color-airport", "#e2ddc9"),
    background: cssToken("--color-airport-label-bg", "rgba(20, 20, 20, 0.75)"),
    padX: 4,
    padY: 1,
    radius: 2,
  };
}

/** Serves each airport's dot and code chip as one image, drawn from the theme's airport tokens. */
function serveAirportImages(map: FlightMap): void {
  const dotColor = cssToken("--color-airport", "#e2ddc9");
  const dotFill = cssToken("--color-airport-fill", "#1a1a1a");
  const label = labelStyle();
  serveImages(
    map,
    IMAGE_PREFIX,
    (code) => {
      const text = measureLabel(code, label);
      const height = Math.max(DOT_BOX_PX, text.height);
      const { ctx, done } = canvas(LABEL_LEFT_PX + DOT_BOX_PX / 2 + text.width, height, Math.max(2, window.devicePixelRatio || 1));
      // The image's left edge is DOT_BOX_PX / 2 left of the airport (icon-offset below).
      ctx.beginPath();
      ctx.arc(DOT_BOX_PX / 2, height / 2, DOT_PX / 2 - 1, 0, 2 * Math.PI);
      ctx.fillStyle = dotFill;
      ctx.fill();
      ctx.lineWidth = 2;
      ctx.strokeStyle = dotColor;
      ctx.stroke();
      drawLabel(ctx, code, label, { x: DOT_BOX_PX / 2 + LABEL_LEFT_PX, y: (height - text.height) / 2 });
      return done();
    },
    label.font,
  );
}

/** The airports source and its one symbol layer, under the trail and the planes. */
function addAirportLayer(map: FlightMap): void {
  const gl = map.gl;
  gl.addSource(SOURCE, {
    type: "geojson",
    data: {
      type: "FeatureCollection",
      features: AIRPORTS.map((ap) => ({ type: "Feature", properties: { code: ap.code, name: ap.name, rank: ap.rank }, geometry: { type: "Point", coordinates: ap.pos } })),
    },
  });
  gl.addLayer(
    {
      id: LAYER,
      type: "symbol",
      source: SOURCE,
      filter: rankFilter(),
      layout: {
        "icon-image": ["concat", IMAGE_PREFIX, ["get", "code"]],
        "icon-anchor": "left",
        "icon-offset": [-DOT_BOX_PX / 2, 0],
        "icon-allow-overlap": true,
        "icon-ignore-placement": true,
      },
    },
    [ROUTE_BOTTOM_LAYER_ID, ROUTE_LAYER_ID, PLANES_LAYER].find((id) => gl.getLayer(id)),
  );
}

/** The airport under `pt`, by its code chip, its dot or (on a phone) the margin around them, as a hit that opens its dossier. */
function airportHit(map: FlightMap, rendered: RenderedQuery, pt: Point, onAirportSelect: (ap: AirportSelection) => void): MapHit | null {
  const label = labelStyle();
  const touch = isPhone() ? TOUCH_PX : 0;
  const reach = Math.max(HIT_PX, touch / 2);
  let best: (AirportTarget & { ap: AirportSelection }) | null = null;
  for (const f of rendered([
    [pt.x - reach, pt.y - reach],
    [pt.x + reach, pt.y + reach],
  ])) {
    const [lon, lat] = (f.geometry as GeoJSON.Point).coordinates;
    const { code, name } = f.properties as { code: string; name: string };
    const at = map.project(lat, lon);
    const target = airportTarget(pt.x - at.x, pt.y - at.y, measureLabel(code, label), touch);
    if (!target) continue;
    const closer = !best || target.part.rank < best.part.rank || (target.part === best.part && target.distance < best.distance);
    if (closer) best = { ...target, ap: { code, name, lat, lon } };
  }
  if (!best) return null;
  const { part, distance, ap } = best;
  return { id: `airport:${ap.code}`, priority: part.priority, distance, activate: () => onAirportSelect(ap) };
}

interface AirportTarget {
  part: AirportPart;
  distance: number;
}

/** Which part of an airport is hit `dx`, `dy` px from its centre, if any: its code chip, its dot, or the margin. */
function airportTarget(dx: number, dy: number, chip: { width: number; height: number }, touch: number): AirportTarget | null {
  const right = LABEL_LEFT_PX + chip.width;
  if (dx >= LABEL_LEFT_PX && dx <= right && Math.abs(dy) <= chip.height / 2) {
    return { part: LABEL, distance: Math.hypot(dx - (LABEL_LEFT_PX + right) / 2, dy) };
  }
  if (Math.abs(dx) <= HIT_PX && Math.abs(dy) <= HIT_PX) return { part: DOT, distance: Math.hypot(dx, dy) };
  // Dot and chip together, widened to the touch size around their middle.
  const middle = (right - DOT_BOX_PX / 2) / 2;
  const halfWidth = Math.max(touch, right + DOT_BOX_PX / 2) / 2;
  if (Math.abs(dx - middle) > halfWidth || Math.abs(dy) > touch / 2) return null;
  return { part: MARGIN, distance: Math.hypot(dx - middle, dy) };
}

/** What the airport layer drew, one entry per airport, for tests. */
function renderedAirports(map: FlightMap, rendered: RenderedQuery): RenderedAirport[] {
  const out = new Map<string, RenderedAirport>();
  for (const f of rendered()) {
    const [lon, lat] = (f.geometry as GeoJSON.Point).coordinates;
    const code = (f.properties as { code: string }).code;
    const at = map.project(lat, lon);
    out.set(`${code}@${lat.toFixed(3)},${lon.toFixed(3)}`, { code, lat, lon, x: at.x, y: at.y });
  }
  return Array.from(out.values());
}
