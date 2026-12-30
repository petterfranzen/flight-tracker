import type { AircraftDossier, SelectedPosition, TrackStatus } from "../types/flight";
import { DIM_AFTER_MS } from "../map/staleness";
import { formatAltitude, formatSpeed, formatVerticalRate, type Units } from "../units";
import { flightStateText } from "./flightStateText";
import { formatAgo } from "./formatAgo";
import { h, clear } from "./h";

/** Formatting and the status line for dossierPanel.ts: no store, no panel state. */

// Past this, "last updated" reads as a warning rather than routine network
// jitter.
export const STALE_POSITION_WARN_MS = 10 * 60_000;

// With a status line shown, or "last seen" all there is to say, no guess beside it at what the silent aircraft is doing.
export function staleSuffix(staleExplanation: string | null | undefined, status: TrackStatus | null, nowMs: number): string {
  if (status && (status.flightStatus?.state === "UNKNOWN" || statusLabel(status, { nowMs }))) return "";
  return ` — ${staleExplanation ?? "no recent updates"}`;
}

export function formatDurationMinutes(totalMinutes: number): string {
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  return hours > 0 ? `${hours}h ${minutes}m` : `${minutes}m`;
}

const FLIGHT_PHASE_LABELS: Record<string, string> = {
  ON_GROUND: "On ground",
  TAKING_OFF: "Taking off",
  CLIMBING: "Climbing",
  LEVEL: "Level",
  CRUISING: "Cruising",
  DESCENDING: "Descending",
  LANDING: "Landing",
};

export function formatFlightPhase(phase: string | null | undefined): string {
  if (!phase) return "—";
  return FLIGHT_PHASE_LABELS[phase] ?? phase;
}

export function formatAirport(name: string | null | undefined, icao: string | null | undefined, iata: string | null | undefined): string {
  const codes = [icao, iata].filter((c): c is string => Boolean(c)).join(" / ");
  if (name) return codes ? `${name} (${codes})` : name;
  return codes || "—";
}

// Wrapped in a div (valid inside <dl>) so the mobile sheet can lay fields out
// two to a row; on desktop the wrapper is `display: contents`, i.e. invisible.
// `wide` fields (long values like airport names) take a full row on mobile.
export function field(dt: string, dd: string, wide = false): HTMLElement {
  return h("div", { className: `details-panel-field${wide ? " details-panel-field--wide" : ""}` }, h("dt", null, dt), h("dd", null, dd));
}

function formatClockTime(iso: string): string {
  return new Date(iso).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" });
}

function formatRadius(radiusM: number): string {
  // Same steps as the backend's status label: 10 m under 1 km, one decimal under 10 km, whole km above.
  if (radiusM < 1000) return `${Math.round(radiusM / 10) * 10} m`;
  return radiusM < 10_000 ? `${(radiusM / 1000).toFixed(1)} km` : `${Math.round(radiusM / 1000)} km`;
}

interface ProviderDisplay {
  name: string;
  /** Set when the provider's terms require a visible credit that links here. */
  creditUrl?: string;
}

// Readable provider names for the confirmed status. AeroDataBox's free plan requires a visible credit linking to
// its site (terms 5.4); Swedavia states no such requirement. An unknown id is shown as it is.
const PROVIDERS: Record<string, ProviderDisplay> = {
  aerodatabox: { name: "AeroDataBox", creditUrl: "https://aerodatabox.com" },
  swedavia: { name: "Swedavia" },
};

function providerName(source: string): string {
  return PROVIDERS[source]?.name ?? source;
}

/** The provider to credit on this status, or null when its terms ask for none. */
function creditedProvider(status: TrackStatus): ProviderDisplay | null {
  if (status.sourceKind !== "confirmed") return null;
  const provider = PROVIDERS[status.source];
  return provider?.creditUrl ? provider : null;
}

const landingRunway = (status: TrackStatus): string =>
  status.landing ? [status.landing.airportIcao, status.landing.runway].filter(Boolean).join(" ") : "";

interface LabelOptions {
  nowMs: number;
  /** The gate shown is a guess. */
  approximate?: boolean;
  /** Not heard from for hours (isLongSilent). */
  longSilent?: boolean;
}

/** What the tracker's estimate adds: where the plane may be by now and when it should land. */
function estimateDetail(status: TrackStatus, { longSilent }: LabelOptions): string {
  // Hours on, the estimate has grown to thousands of km: the last report says more (see writeUpdatedLine).
  if (longSilent) return "";
  const estimate = status.estimate ? ` · est. ±${formatRadius(status.estimate.radiusM)}` : "";
  const landing = status.landing ? ` · landing ~${formatClockTime(status.landing.touchdownAt)} ${landingRunway(status)}` : "";
  return `${estimate}${landing}`;
}

function inferredDetail(status: TrackStatus): string {
  const runway = landingRunway(status);
  const confidence = status.confidence != null ? ` ${Math.round(status.confidence * 100)}%` : "";
  return `${confidence} (inferred)${runway ? ` · ${runway}` : ""}`;
}

function gateDetail(status: TrackStatus, { approximate }: LabelOptions): string {
  const credit = creditedProvider(status);
  // A guess is not the gate: say so on the line that names it.
  const approx = approximate ? " · approx. position" : "";
  return ` · at gate${status.gate ? ` ${status.gate}` : ""} (confirmed${credit ? ` · ${credit.name}` : ""}${approx})`;
}

/** What the panel adds to the shared words, by how the tracker knows. */
const DETAILS: Record<TrackStatus["state"], (status: TrackStatus, options: LabelOptions) => string> = {
  LIVE: () => "",
  COVERAGE_LOST: estimateDetail,
  LANDED_INFERRED: inferredDetail,
  ON_GROUND: () => " (ADS-B)",
  LANDED_CONFIRMED: (status) => ` (confirmed · ${providerName(status.source)})`,
  AT_GATE: gateDetail,
};

/**
 * The dossier's status line: the words every place uses for this state, then what only the panel knows.
 * Null for a plane in the air as usual (Phase says it) and for one lost from sight ("Last seen …" says it).
 */
export function statusLabel(status: TrackStatus, options: LabelOptions): string | null {
  const detail = DETAILS[status.state](status, options);
  const state = status.flightStatus?.state;
  if (state === "UNKNOWN" || (state === "IN_AIR" && !detail)) return null;
  const text = flightStateText(status.flightStatus, options.nowMs);
  return text && text + detail;
}

/** The label's text with the credited provider's name turned into a link to its site. */
function creditedContent(text: string, status: TrackStatus): (string | HTMLElement)[] {
  // The credit is a real link: the provider's name inside the label becomes the anchor.
  const credit = creditedProvider(status);
  const at = credit ? text.lastIndexOf(credit.name) : -1;
  if (!credit || at < 0) return [text];
  return [
    text.slice(0, at),
    h("a", { className: "details-panel-status-credit", href: credit.creditUrl, target: "_blank", rel: "noopener noreferrer" }, credit.name),
    text.slice(at + credit.name.length),
  ];
}

/** The status line's element, or null when there is nothing to say. */
export function statusLine(status: TrackStatus | null, options: LabelOptions): HTMLElement | null {
  const text = status && statusLabel(status, options);
  if (!status || !text) return null;
  return h(
    "p",
    { className: `details-panel-status details-panel-status--${status.sourceKind}`, "data-track-state": status.state, "data-source-kind": status.sourceKind },
    creditedContent(text, status),
  );
}

export function isStale(observedAtIso: string, nowMs: number): boolean {
  return nowMs - new Date(observedAtIso).getTime() > STALE_POSITION_WARN_MS;
}

/** Not heard from for hours: the map dims such a plane, and its last values say nothing about now. */
export function isLongSilent(observedAtIso: string, nowMs: number): boolean {
  return nowMs - new Date(observedAtIso).getTime() > DIM_AFTER_MS;
}

export interface UpdatedLineInput {
  observedAt: string;
  nowMs: number;
  staleExplanation: string | null | undefined;
  status: TrackStatus | null;
}

/**
 * (Re)writes the "Last updated …" line, with the stale warning past
 * STALE_POSITION_WARN_MS; "Last seen at ARN …" once the plane has been silent for hours.
 */
export function writeUpdatedLine(el: HTMLElement, { observedAt, nowMs, staleExplanation, status }: UpdatedLineInput): void {
  const stale = isStale(observedAt, nowMs);
  el.className = `details-panel-updated${stale ? " details-panel-updated--stale" : ""}`;
  clear(el);
  const airport = status?.lastSeenAirport ? ` at ${status.lastSeenAirport}` : "";
  const what = isLongSilent(observedAt, nowMs) ? `Last seen${airport}` : "Last updated";
  el.append(stale ? "⚠ " : "", `${what} ${formatAgo(observedAt, nowMs)}`, stale ? staleSuffix(staleExplanation, status, nowMs) : "");
}

const LANDED_STATES = new Set<TrackStatus["state"]>(["LANDED_INFERRED", "LANDED_CONFIRMED", "AT_GATE"]);

interface FieldContext {
  pos: SelectedPosition;
  dossier: AircraftDossier | null;
  /** The flight has landed, or sat on the ground with nothing heard for a while. */
  over: boolean;
  stale: boolean;
  longSilent: boolean;
  onGround: boolean;
  /** By the estimate already at its airport: no ETA left to give. */
  due: boolean;
  units: Units;
}

// Speed, climb and ETA describe a flight in progress. Once it has landed
// (or sits on the ground with nothing heard for a while) the last airborne
// values are history, not its state: "—". Stale but still flying, they are
// shown as what they were at the last report. After hours of silence even
// that is history: only the fields that still say something are listed.
export function fieldContext(pos: SelectedPosition, dossier: AircraftDossier | null, status: TrackStatus | null, nowMs: number, units: Units): FieldContext {
  const stale = isStale(pos.observedAt, nowMs);
  const landed = status != null && LANDED_STATES.has(status.state);
  const over = landed || (stale && Boolean(pos.onGround));
  const onGround = over || Boolean(pos.onGround) || status?.state === "ON_GROUND";
  return { pos, dossier, over, stale, longSilent: isLongSilent(pos.observedAt, nowMs), onGround, due: status?.flightStatus?.state === "SHOULD_BE_LANDING", units };
}

function motion(ctx: FieldContext, text: string | null): string {
  if (text == null || ctx.over || ctx.longSilent) return "—";
  return ctx.stale ? `${text} (at last report)` : text;
}

// The phase comes with the vertical rate it is shown beside, so the two agree
// (the dossier is read only once, and is used until the first poll; null in a poll means no phase). A landed status outranks it, so the panel
// never says "Landing" beside "Landed" or "At gate".
function phase(ctx: FieldContext): string {
  if (ctx.onGround) return FLIGHT_PHASE_LABELS.ON_GROUND;
  return ctx.longSilent ? "—" : formatFlightPhase(ctx.pos.flightPhase === undefined ? ctx.dossier?.flightPhase : ctx.pos.flightPhase);
}

const orDash = <T>(value: T | null | undefined, format: (v: T) => string): string => (value != null ? format(value) : "—");

interface FieldSpec {
  label: string;
  value: (ctx: FieldContext) => string;
  wide?: boolean;
}

const AIRCRAFT_FIELDS: FieldSpec[] = [
  { label: "Type", value: ({ dossier }) => dossier?.model || "—" },
  { label: "Registration", value: ({ dossier }) => dossier?.registration || "—" },
  { label: "Operator", value: ({ dossier }) => dossier?.operator || "—" },
  { label: "Origin", wide: true, value: ({ dossier }) => formatAirport(dossier?.originAirportName, dossier?.originAirport, dossier?.originAirportIata) },
  {
    label: "Destination",
    wide: true,
    value: ({ dossier }) => formatAirport(dossier?.destinationAirportName, dossier?.destinationAirport, dossier?.destinationAirportIata),
  },
  { label: "Phase", value: phase },
  // Clamped at 0: barometric altitude reads a few meters negative on the
  // ground fairly often (sensor noise), and "-23 m" for a parked
  // aircraft reads as a bug, not as a precision artifact.
  { label: "Altitude", value: ({ pos, units, longSilent }) => orDash(longSilent ? null : pos.altitudeM, (m) => formatAltitude(Math.max(0, m), units)) },
  // Never below zero: that's a barometric reading on a high-pressure day, not a cruise.
  { label: "Cruising altitude", value: ({ dossier, units }) => orDash(dossier?.cruisingAltitudeM, (m) => (m > 0 ? formatAltitude(m, units) : "—")) },
  { label: "Speed", value: (ctx) => motion(ctx, orNull(ctx.pos.velocityMs, (v) => formatSpeed(v, ctx.units))) },
  // Signed, not just magnitude: the sign is the only thing that says
  // climbing vs. descending. Level flight reads "+0.0 m/s", not a bare 0.
  { label: "Vertical rate", value: (ctx) => motion(ctx, orNull(ctx.pos.verticalRateMs, (v) => formatVerticalRate(v, ctx.units))) },
  { label: "Flight time", value: ({ dossier }) => orDash(dossier?.flightMinutes, formatDurationMinutes) },
  { label: "ETA", value: (ctx) => (ctx.onGround || ctx.due ? "—" : motion(ctx, orNull(ctx.dossier?.etaMinutes, formatDurationMinutes))) },
];

function orNull<T>(value: T | null | undefined, format: (v: T) => string): string | null {
  return value != null ? format(value) : null;
}

export function aircraftFields(ctx: FieldContext): HTMLElement {
  const fields = AIRCRAFT_FIELDS.map((f) => ({ ...f, text: f.value(ctx) })).filter((f) => !(ctx.longSilent && f.text === "—"));
  return h("dl", { className: "details-panel-fields" }, fields.map((f) => field(f.label, f.text, f.wide)));
}
