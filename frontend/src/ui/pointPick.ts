import type { AppStore } from "../state/appState";
import { noteDeviceFix } from "../map/savedView";
import type { Bounds, LiveMarker } from "../types/flight";
import { activateModal, type ModalHandle } from "./a11y";
import { createCameraHeading, turnDeg, type CameraHeading } from "./cameraHeading";
import { closeControlPanel } from "./controlStack";
import { h, clear } from "./h";
import { isTouchDevice } from "./touchDevice";
import "../components/PointPick.css";

/**
 * "Point at a plane" (MVP of section9-hq#462): hold the phone towards a plane
 * and pick it from a short list. The phone's position (Geolocation) and the
 * camera's direction (ui/cameraHeading.ts) rank the aircraft the app already
 * holds. A phone compass is good to ±10-20° at best and a report can be a
 * minute old, so this is a forgiving shortlist, never an automatic pick: the
 * user taps one, and it goes through the same selectAircraft funnel as flight
 * search. With nothing in line it offers the planes nearby, labelled as such.
 *
 * The camera preview is only a viewfinder. Nothing leaves the device: no
 * request is made, and neither the position nor any frame is stored.
 */

/** Half-width of the line-of-sight cone for a plane whose position is certain, degrees: covers a compass 20° off. */
export const CONE_DEG = 25;
/** However uncertain the position, a plane further off the camera than this is not a match. */
export const MAX_CONE_DEG = 60;
/**
 * Planes further than this are not something you can point at: beyond it a
 * cruising plane sits only a few degrees above the horizon, so it cannot be
 * picked out of the scene.
 */
export const MAX_RANGE_KM = 50;
export const MAX_CANDIDATES = 5;
export const MAX_NEARBY = 3;
/** Nearby planes are offered up to this far either side of the camera, degrees. */
export const NEARBY_DEG = 90;
/** How old an observation may be before where the plane is now is anyone's guess. */
export const MAX_AGE_S = 180;
/** Ground speeds a plane in the air may have, m/s: approach is ~70, cruise ~250. The marker does not say. */
const MAX_SPEED_MS = 250;
const SPEED_STEPS = 25;
/** Sideways drift off the reported track (turns, wind), and its floor. */
const DRIFT_MS = 15;
const DRIFT_MIN_KM = 0.3;
/** Without a reported track the plane may have gone anywhere. */
const DRIFT_NO_TRACK_MS = 100;
/** The list is rebuilt at most this often while the heading moves. */
const RENDER_MS = 250;
/** A finger on the list freezes it this long, so a row cannot change under the tap. */
const TOUCH_HOLD_MS = 700;
/** The map must hold planes at least this far around the user for the list to be complete enough. */
const COVER_KM = 10;

export interface Candidate {
  marker: LiveMarker;
  distanceKm: number;
  /** Signed angle from the camera to the plane, degrees; positive is to the right. */
  offDeg: number;
  /** The report is old enough that the distance is a guess. */
  approximate: boolean;
}

const R_KM = 6371;
const RAD = Math.PI / 180;

export function distanceKm(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const dLat = (lat2 - lat1) * RAD;
  const dLon = (lon2 - lon1) * RAD;
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(lat1 * RAD) * Math.cos(lat2 * RAD) * Math.sin(dLon / 2) ** 2;
  return 2 * R_KM * Math.asin(Math.min(1, Math.sqrt(a)));
}

/** Initial great-circle bearing from 1 to 2, degrees clockwise from north. */
export function bearingDeg(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const y = Math.sin((lon2 - lon1) * RAD) * Math.cos(lat2 * RAD);
  const x = Math.cos(lat1 * RAD) * Math.sin(lat2 * RAD) - Math.sin(lat1 * RAD) * Math.cos(lat2 * RAD) * Math.cos((lon2 - lon1) * RAD);
  return (Math.atan2(y, x) / RAD + 360) % 360;
}

/**
 * Whether the plane may be in the air now. COVERAGE_LOST (silent for 60 s) is
 * what a landing plane normally becomes below radar coverage, so it counts; so
 * does a landing the server only inferred. `state` is absent on a WebSocket
 * frame, where onGround decides.
 */
function mayBeAirborne(m: LiveMarker): boolean {
  if (m.onGround === true) return false;
  return m.state == null || m.state === "LIVE" || m.state === "COVERAGE_LOST" || m.state === "LANDED_INFERRED";
}

interface Point {
  distanceKm: number;
  offDeg: number;
}

/**
 * Where the plane may be now, as seen from the user: its reported track
 * followed at every plausible speed for the age of the report. The first point
 * is the drawn position itself, which for a snapshot is often the server's
 * estimate for "now" already; the marker does not say which it is, so both
 * readings have to be covered.
 */
function whereNow(m: LiveMarker, user: { lat: number; lon: number }, heading: number, ageS: number): Point[] {
  const steps = m.headingDeg == null || ageS <= 0 ? 0 : SPEED_STEPS;
  const track = (m.headingDeg ?? 0) * RAD;
  const kmPerDeg = R_KM * RAD;
  const out: Point[] = [];
  for (let i = 0; i <= steps; i++) {
    const km = steps === 0 ? 0 : (((MAX_SPEED_MS * i) / steps) * ageS) / 1000;
    const lat = m.latitude + (km * Math.cos(track)) / kmPerDeg;
    const lon = m.longitude + (km * Math.sin(track)) / (kmPerDeg * Math.cos(m.latitude * RAD));
    out.push({ distanceKm: distanceKm(user.lat, user.lon, lat, lon), offDeg: turnDeg(heading, bearingDeg(user.lat, user.lon, lat, lon)) });
  }
  return out;
}

/** How far off the camera a plane at `p` may appear and still be the one pointed at. */
function slackDeg(p: Point, m: LiveMarker, ageS: number, elevation: number): number {
  const driftKm = Math.max(DRIFT_MIN_KM, ((m.headingDeg == null ? DRIFT_NO_TRACK_MS : DRIFT_MS) * ageS) / 1000);
  const drift = Math.atan2(driftKm, p.distanceKm) / RAD;
  // Looking up, the same error in the sky spans more compass degrees.
  const steep = Math.max(0.5, Math.cos(Math.max(0, elevation) * RAD));
  return Math.min(MAX_CONE_DEG, (CONE_DEG + drift) / steep);
}

/** The airborne planes with a recent enough report, once each, with its age. */
function* pointable(markers: Iterable<LiveMarker>, now: number): Generator<{ m: LiveMarker; ageS: number }> {
  const seen = new Set<string>();
  for (const m of markers) {
    if (seen.has(m.icao24)) continue;
    seen.add(m.icao24);
    const ageS = Math.max(0, (now - Date.parse(m.observedAt)) / 1000);
    if (mayBeAirborne(m) && ageS <= MAX_AGE_S) yield { m, ageS }; // a NaN age fails the comparison
  }
}

/** Older than this, the plane may be kilometres from where it was reported. */
const APPROXIMATE_AGE_S = 20;

/** The planes that may be where the camera points, most likely first. */
export function rankCandidates(
  markers: Iterable<LiveMarker>,
  user: { lat: number; lon: number },
  heading: number,
  now: number = Date.now(),
  elevation = 0,
): Candidate[] {
  const out: { c: Candidate; score: number }[] = [];
  for (const { m, ageS } of pointable(markers, now)) {
    const points = whereNow(m, user, heading, ageS);
    let sum = 0;
    let best: Point | null = null;
    let bestFit = 0;
    for (const p of points) {
      const slack = slackDeg(p, m, ageS, elevation);
      if (p.distanceKm > MAX_RANGE_KM || Math.abs(p.offDeg) > slack) continue;
      // In line beats off to the side, and near beats far: a near plane is the one you see.
      const fit = Math.exp(-2 * (p.offDeg / slack) ** 2) / (1 + (p.distanceKm / 20) ** 2);
      sum += fit;
      if (fit > bestFit) {
        bestFit = fit;
        best = p;
      }
    }
    if (!best) continue;
    // Half the mean, so a plane that could be anywhere ranks below one known to be there.
    const score = ((bestFit + sum / points.length) / 2) * (m.state === "LANDED_INFERRED" ? 0.3 : 1);
    out.push({ c: { marker: m, ...best, approximate: ageS > APPROXIMATE_AGE_S }, score });
  }
  return out
    .sort((a, b) => b.score - a.score)
    .slice(0, MAX_CANDIDATES)
    .map((x) => x.c);
}

/**
 * The nearest planes in the wider direction (NEARBY_DEG either side), for when
 * nothing is in line; every direction while the heading is unknown.
 */
export function nearbyPlanes(
  markers: Iterable<LiveMarker>,
  user: { lat: number; lon: number },
  heading: number | null,
  now: number = Date.now(),
): Candidate[] {
  const out: Candidate[] = [];
  for (const { m, ageS } of pointable(markers, now)) {
    const [p] = whereNow(m, user, heading ?? 0, 0);
    if (p.distanceKm > MAX_RANGE_KM || (heading != null && Math.abs(p.offDeg) > NEARBY_DEG)) continue;
    out.push({ marker: m, ...p, approximate: ageS > APPROXIMATE_AGE_S });
  }
  return out.sort((a, b) => a.distanceKm - b.distanceKm).slice(0, MAX_NEARBY);
}

/**
 * Whether the map holds the planes around the user: only a zoomed-in map holds
 * every plane, and only those in its view (`loaded`; null when zoomed out).
 */
export function coversUser(loaded: Bounds | null, user: { lat: number; lon: number }): boolean {
  if (!loaded) return false;
  const dLat = COVER_KM / (R_KM * RAD);
  const dLon = dLat / Math.max(0.01, Math.cos(user.lat * RAD));
  return user.lat - dLat >= loaded.latMin && user.lat + dLat <= loaded.latMax && user.lon - dLon >= loaded.lonMin && user.lon + dLon <= loaded.lonMax;
}

type OrientationEventWithCompass = DeviceOrientationEvent & { webkitCompassHeading?: number; webkitCompassAccuracy?: number };
type OrientationCtor = { requestPermission?: () => Promise<"granted" | "denied"> };

function cameraIcon(): SVGElement {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("aria-hidden", "true");
  svg.setAttribute("focusable", "false");
  svg.setAttribute("class", "point-pick-icon");
  // A camera: body, viewfinder hump and lens, as a thin line icon.
  svg.innerHTML = '<rect x="2.5" y="6.5" width="19" height="13" rx="2" /><path d="M8 6.5 9.5 4h5L16 6.5" /><circle cx="12" cy="13" r="4" />';
  return svg;
}

/**
 * Mounts the entry button at the top of the flight search panel in `root`
 * (the control stack): "near flight search", and on a phone it adds no FAB to
 * a stack that already fills the left edge. `livePlanes` returns the aircraft
 * the app holds right now (the drawn markers and the overview set); it is
 * read on every update, so the list follows the live state. `loadedArea` is
 * the area it holds every plane of (null when zoomed out), so the panel can say
 * when planes near the user may be missing. It never fetches them itself: a
 * request for the user's surroundings would give their position away.
 *
 * Mounts nothing on desktop (touchDevice.ts): there is no phone to point.
 */
export function mount(root: HTMLElement, store: AppStore, livePlanes: () => Iterable<LiveMarker>, loadedArea: () => Bounds | null): () => void {
  if (!isTouchDevice()) return () => {};

  const button = h(
    "button",
    { type: "button", className: "point-pick-button", "aria-haspopup": "dialog", onClick: () => open() },
    cameraIcon(),
    "Point at a plane",
  );
  const container = h("div", { className: "point-pick" }, button);
  (root.querySelector<HTMLElement>(".flight-search-pick") ?? root).appendChild(container);

  let overlay: HTMLElement | null = null;
  let modal: ModalHandle | null = null;
  let stream: MediaStream | null = null;
  let geoWatch: number | null = null;
  let user: { lat: number; lon: number } | null = null;
  let camera: CameraHeading = createCameraHeading();
  let cameraNote = "";
  let orientationNote = "";
  let geoNote = "";
  let renderTimer: ReturnType<typeof setTimeout> | null = null;
  let lastKey = "";
  let holdListUntil = 0;

  let video: HTMLVideoElement;
  let headingOut: HTMLElement;
  let status: HTMLElement;
  let list: HTMLElement;
  let area: HTMLElement;

  function onOrientation(e: Event): void {
    const ev = e as OrientationEventWithCompass;
    camera.update(
      {
        alpha: ev.alpha ?? null,
        beta: ev.beta ?? null,
        gamma: ev.gamma ?? null,
        absolute: e.type === "deviceorientationabsolute" || ev.absolute === true,
        compass: ev.webkitCompassHeading,
        compassAccuracy: ev.webkitCompassAccuracy,
      },
      performance.now(),
    );
    scheduleRender();
  }

  function startOrientation(): void {
    if (typeof window.DeviceOrientationEvent === "undefined") {
      orientationNote = "This device has no compass, so the list cannot follow where you point.";
      return;
    }
    const listen = () => {
      window.addEventListener("deviceorientationabsolute", onOrientation);
      window.addEventListener("deviceorientation", onOrientation);
    };
    const ctor = window.DeviceOrientationEvent as unknown as OrientationCtor;
    if (typeof ctor.requestPermission === "function") {
      // iOS (and recent Chrome): must be called from the tap itself, before any await.
      ctor
        .requestPermission()
        .then((answer) => {
          if (answer === "granted") listen();
          else orientationNote = "Motion & orientation access was denied. Allow it in your browser settings to use the compass.";
          scheduleRender();
        })
        .catch(() => {
          orientationNote = "The compass could not be started.";
          scheduleRender();
        });
    } else {
      listen();
    }
  }

  function startGeolocation(): void {
    const geo = typeof navigator !== "undefined" ? navigator.geolocation : undefined;
    if (!geo) {
      geoNote = "Location is not available in this browser.";
      return;
    }
    geoWatch = geo.watchPosition(
      (pos) => {
        user = { lat: pos.coords.latitude, lon: pos.coords.longitude };
        noteDeviceFix(user); // so a map view around it is never saved
        geoNote = "";
        scheduleRender();
      },
      (err) => {
        geoNote =
          err.code === err.PERMISSION_DENIED
            ? "Location permission was denied. Turn it on in your browser settings to use this."
            : "Your location could not be determined.";
        scheduleRender();
      },
      { enableHighAccuracy: true, maximumAge: 5_000, timeout: 15_000 },
    );
  }

  function startCamera(): void {
    const media = typeof navigator !== "undefined" ? navigator.mediaDevices : undefined;
    if (!media?.getUserMedia) {
      cameraNote = "No camera here: point the top of your phone at the plane instead.";
      return;
    }
    media
      .getUserMedia({ video: { facingMode: { ideal: "environment" } }, audio: false })
      .then((s) => {
        if (!overlay) {
          s.getTracks().forEach((t) => t.stop());
          return;
        }
        stream = s;
        video.srcObject = s;
        video.hidden = false;
        video.play().catch(() => {});
      })
      .catch(() => {
        cameraNote = "Camera unavailable: point the back of your phone at the plane instead.";
        scheduleRender();
      });
  }

  function choose(m: LiveMarker): void {
    store.get("selectAircraft")(m);
    close();
  }

  function scheduleRender(): void {
    if (!overlay || renderTimer) return;
    renderTimer = setTimeout(() => {
      renderTimer = null;
      render();
    }, RENDER_MS);
  }

  interface PickState {
    message: string;
    candidates: Candidate[];
    /** The planes are merely nearby, not where the camera points. */
    nearby: boolean;
  }

  /** What the status line says, and the planes to list (none until the position is known). */
  function pickState(): PickState {
    if (geoNote || !user) return { message: geoNote || orientationNote || "Finding your location…", candidates: [], nearby: false };
    const heading = camera.heading();
    if (heading != null) {
      const candidates = rankCandidates(livePlanes(), user, heading, Date.now(), camera.elevation());
      if (candidates.length > 0) return { message: "", candidates, nearby: false };
    }
    const candidates = nearbyPlanes(livePlanes(), user, heading);
    const also = candidates.length > 0 ? " Nearby, but not a match:" : "";
    if (heading != null) {
      return { message: also ? `No plane in line with the camera.${also}` : "No plane we can see in that direction. Turn slowly.", candidates, nearby: true };
    }
    const waiting = camera.needsLevelling()
      ? "Lay the phone flat for a second so the compass can settle, then raise it again."
      : "Waiting for the compass… Move the phone in a figure eight if it stays empty.";
    return { message: (orientationNote || waiting) + also, candidates, nearby: true };
  }

  /** "turn right 40°": which way a plane that is not in line lies. */
  function turnHint(c: Candidate): string {
    const deg = Math.round(Math.abs(c.offDeg) / 10) * 10;
    return deg === 0 ? "straight ahead" : `turn ${c.offDeg > 0 ? "right" : "left"} ${deg}°`;
  }

  function candidateItem(c: Candidate, hint: string): HTMLElement {
    const name = c.marker.callsign?.trim() || c.marker.icao24.toUpperCase();
    const km = !c.approximate && c.distanceKm < 10 ? c.distanceKm.toFixed(1) : String(Math.max(1, Math.round(c.distanceKm)));
    return h(
      "li",
      null,
      h(
        "button",
        {
          type: "button",
          className: "point-pick-candidate",
          "data-icao24": c.marker.icao24,
          "aria-label": `Select ${name}, ${c.approximate ? "about " : ""}${km} kilometres away${hint && `, ${hint}`}`,
          onClick: () => choose(c.marker),
        },
        h("span", { className: "point-pick-callsign" }, name),
        h("span", { className: "point-pick-distance" }, `${c.approximate ? "~" : ""}${km} km${hint && ` · ${hint}`}`),
      ),
    );
  }

  /** Rebuilds the list only when what it says changed, and never under a finger. */
  function renderList({ candidates, nearby }: PickState): void {
    if (performance.now() < holdListUntil) return;
    const rows = candidates.map((c) => ({ c, hint: nearby && camera.heading() != null ? turnHint(c) : "" }));
    const key = rows.map(({ c, hint }) => `${c.marker.icao24}:${Math.round(c.distanceKm)}:${hint}`).join(",");
    if (key === lastKey) return;
    lastKey = key;
    clear(list);
    list.setAttribute("aria-label", nearby ? "Aircraft nearby" : "Aircraft where you point");
    for (const { c, hint } of rows) list.appendChild(candidateItem(c, hint));
  }

  /** Planes near the user are missing when the map is elsewhere or zoomed out: say so. */
  function areaNote(): string {
    if (!user || coversUser(loadedArea(), user)) return "";
    return "Planes near you may be missing: this uses what the map shows. Close it and zoom the map to 20-100 km around you.";
  }

  function render(): void {
    if (!overlay) return;
    const heading = camera.heading();
    headingOut.textContent = heading == null ? "Heading —" : `Heading ${Math.round(heading) % 360}°`;
    const state = pickState();
    area.textContent = areaNote();
    const text = [cameraNote, state.message].filter(Boolean).join(" ");
    if (status.textContent !== text) status.textContent = text; // a live region: only speak up on a change
    renderList(state);
  }

  function open(): void {
    if (overlay) return;
    cameraNote = orientationNote = geoNote = "";
    camera = createCameraHeading();
    lastKey = "";
    holdListUntil = 0;
    video = h("video", { className: "point-pick-video", "aria-hidden": "true", muted: true, autoplay: true, playsinline: true });
    video.muted = true;
    video.hidden = true;
    headingOut = h("p", { className: "point-pick-heading" });
    status = h("p", { className: "point-pick-status", role: "status", "aria-live": "polite" });
    list = h("ul", { className: "point-pick-list", "aria-label": "Aircraft where you point" });
    area = h("p", { className: "point-pick-note point-pick-area" });
    list.addEventListener("pointerdown", () => {
      holdListUntil = performance.now() + TOUCH_HOLD_MS;
    });
    const closeButton = h("button", { type: "button", className: "point-pick-close", "aria-label": "Close", onClick: () => close() }, "✕");
    overlay = h(
      "div",
      { className: "point-pick-overlay", role: "dialog", "aria-modal": "true", "aria-label": "Point at a plane" },
      video,
      h("div", { className: "point-pick-reticle", "aria-hidden": "true" }),
      h(
        "div",
        { className: "point-pick-sheet" },
        h("div", { className: "point-pick-bar" }, headingOut, closeButton),
        status,
        list,
        area,
        h("p", { className: "point-pick-note" }, "Compasses are rough and reports lag, so this lists every plane that may be there, likeliest first. Nothing leaves your phone."),
      ),
    );
    // Inside .app-shell for its font and focus ring; fixed, so not clipped by the stack column.
    (root.closest(".app-shell") ?? document.body).appendChild(overlay);
    button.setAttribute("aria-expanded", "true");

    // The permission prompts all start from this tap (iOS requires it for
    // orientation; requestPermission is the first call, before any await).
    startOrientation();
    startGeolocation();
    startCamera();
    render();
    // On a phone the search panel is a modal of its own: close it first, and
    // hand focus back to its FAB, since this button is hidden with it.
    closeControlPanel("search");
    const returnTo = button.getClientRects().length > 0 ? button : root.querySelector<HTMLElement>(".flight-search-fab");
    modal = activateModal(overlay, { onEscape: close, returnTo, initial: closeButton });
  }

  function close(): void {
    if (!overlay) return;
    window.removeEventListener("deviceorientationabsolute", onOrientation);
    window.removeEventListener("deviceorientation", onOrientation);
    if (geoWatch != null) navigator.geolocation?.clearWatch(geoWatch);
    geoWatch = null;
    stream?.getTracks().forEach((t) => t.stop());
    stream = null;
    if (renderTimer) clearTimeout(renderTimer);
    renderTimer = null;
    user = null;
    overlay.remove();
    overlay = null;
    button.setAttribute("aria-expanded", "false");
    modal?.release();
    modal = null;
  }

  return () => {
    close();
    container.remove();
  };
}
