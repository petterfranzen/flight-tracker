import type { AppStore } from "../state/appState";
import type { LiveMarker } from "../types/flight";
import { activateModal, type ModalHandle } from "./a11y";
import { closeControlPanel } from "./controlStack";
import { h, clear } from "./h";
import { isTouchDevice } from "./touchDevice";
import "../components/PointPick.css";

/**
 * "Point at a plane" (MVP of section9-hq#462): hold the phone towards a plane
 * and pick it from a short list. The phone's position (Geolocation) and
 * compass heading (DeviceOrientation) rank the aircraft the app already holds
 * by how far their bearing from the user is from where the phone points. A
 * phone compass is good to ±10–20° at best, so this is a shortlist inside a
 * ±CONE_DEG cone, never an automatic pick: the user taps one, and it goes
 * through the same selectAircraft funnel as flight search.
 *
 * The camera preview is only a viewfinder. Nothing leaves the device: no
 * request is made, and neither the position nor any frame is stored.
 */

/** Half-width of the line-of-sight cone, degrees. */
export const CONE_DEG = 15;
/**
 * Planes further than this are not something you can point at: beyond it a
 * cruising plane sits only a few degrees above the horizon, so it cannot be
 * picked out of the scene.
 */
export const MAX_RANGE_KM = 50;
export const MAX_CANDIDATES = 3;
/** How old an observation may be before it is a guess, not where the plane is. */
export const MAX_AGE_S = 60;
/** The list is rebuilt at most this often while the heading moves. */
const RENDER_MS = 250;

export interface Candidate {
  marker: LiveMarker;
  distanceKm: number;
  /** Absolute angle between the plane's bearing and the heading, degrees. */
  offDeg: number;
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
 * A marker we can be confident is really there: an observed fix, not an
 * estimate, and fresh enough that the plane is still about where it reports.
 * `state` is absent on markers from older or partial sources, so a marker
 * without it counts as observed unless it is explicitly on the ground.
 */
function isConfident(m: LiveMarker, now: number): boolean {
  const observed = m.state === "LIVE" || (m.state == null && m.onGround !== true);
  const at = Date.parse(m.observedAt);
  return observed && Number.isFinite(at) && now - at <= MAX_AGE_S * 1000;
}

/** The planes inside the cone around `heading`, nearest in angle first. */
export function rankCandidates(
  markers: Iterable<LiveMarker>,
  user: { lat: number; lon: number },
  heading: number,
  now: number = Date.now(),
): Candidate[] {
  const seen = new Set<string>();
  const out: Candidate[] = [];
  for (const m of markers) {
    if (seen.has(m.icao24)) continue;
    seen.add(m.icao24);
    if (!isConfident(m, now)) continue;
    const d = distanceKm(user.lat, user.lon, m.latitude, m.longitude);
    if (d > MAX_RANGE_KM) continue;
    const diff = Math.abs(bearingDeg(user.lat, user.lon, m.latitude, m.longitude) - heading) % 360;
    const offDeg = diff > 180 ? 360 - diff : diff;
    if (offDeg <= CONE_DEG) out.push({ marker: m, distanceKm: d, offDeg });
  }
  out.sort((a, b) => a.offDeg - b.offDeg || a.distanceKm - b.distanceKm);
  return out.slice(0, MAX_CANDIDATES);
}

/**
 * Which way the back of the phone (the camera) points, degrees clockwise from
 * true/magnetic north, from an absolute orientation reading. The W3C
 * DeviceOrientation spec's compass-heading example; it projects the device's
 * -z axis onto the horizon, so it holds whether the phone is upright or tilted.
 */
export function headingFromAngles(alpha: number, beta: number, gamma: number): number {
  const a = alpha * RAD;
  const b = beta * RAD;
  const g = gamma * RAD;
  const vx = -Math.cos(a) * Math.sin(g) - Math.sin(a) * Math.sin(b) * Math.cos(g);
  const vy = -Math.sin(a) * Math.sin(g) + Math.cos(a) * Math.sin(b) * Math.cos(g);
  // Lying flat the camera points at the ground: fall back to the top edge.
  if (Math.hypot(vx, vy) < 0.1) return (360 - alpha) % 360;
  return (Math.atan2(vx, vy) / RAD + 360) % 360;
}

type OrientationEventWithCompass = DeviceOrientationEvent & { webkitCompassHeading?: number };
type OrientationCtor = { requestPermission?: () => Promise<"granted" | "denied"> };

function cameraIcon(): SVGElement {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("aria-hidden", "true");
  svg.setAttribute("focusable", "false");
  svg.setAttribute("class", "point-pick-icon");
  // A camera: body, viewfinder hump and lens, in the dock's line-icon weight.
  svg.innerHTML = '<rect x="2.5" y="6.5" width="19" height="13" rx="2" /><path d="M8 6.5 9.5 4h5L16 6.5" /><circle cx="12" cy="13" r="4" />';
  return svg;
}

/**
 * Mounts the entry button at the top of the flight search panel in `root`
 * (the control stack): "near flight search", and on a phone it adds no FAB to
 * a stack that already fills the left edge. `livePlanes` returns the aircraft
 * the app holds right now (the drawn markers and the overview set); it is
 * read on every update, so the list follows the live state.
 *
 * Mounts nothing on desktop (touchDevice.ts): there is no phone to point.
 */
export function mount(root: HTMLElement, store: AppStore, livePlanes: () => Iterable<LiveMarker>): () => void {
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
  let heading: number | null = null;
  let cameraNote = "";
  let orientationNote = "";
  let geoNote = "";
  let renderTimer: ReturnType<typeof setTimeout> | null = null;
  let lastKey = "";

  let video: HTMLVideoElement;
  let headingOut: HTMLElement;
  let status: HTMLElement;
  let list: HTMLElement;

  function onOrientation(e: Event): void {
    const ev = e as OrientationEventWithCompass;
    let next: number | null = null;
    if (typeof ev.webkitCompassHeading === "number" && Number.isFinite(ev.webkitCompassHeading)) {
      next = ev.webkitCompassHeading; // iOS: already a compass heading
    } else if ((e.type === "deviceorientationabsolute" || ev.absolute) && ev.alpha != null) {
      next = headingFromAngles(ev.alpha, ev.beta ?? 0, ev.gamma ?? 0);
    }
    if (next == null) return;
    heading = next;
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

  /** What the status line says, and the planes to list (none until the position and heading are known). */
  function pickState(): { message: string; candidates: Candidate[] } {
    const note = geoNote || orientationNote;
    if (note) return { message: note, candidates: [] };
    if (!user) return { message: "Finding your location…", candidates: [] };
    if (heading == null) {
      return { message: "Waiting for the compass… Hold the phone upright and move it in a figure eight if it stays empty.", candidates: [] };
    }
    const candidates = rankCandidates(livePlanes(), user, heading);
    if (candidates.length === 0) return { message: "No plane we can see clearly in that direction. Turn slowly.", candidates };
    return { message: "", candidates };
  }

  function candidateItem(c: Candidate): HTMLElement {
    const name = c.marker.callsign?.trim() || c.marker.icao24.toUpperCase();
    const km = c.distanceKm < 10 ? c.distanceKm.toFixed(1) : String(Math.round(c.distanceKm));
    return h(
      "li",
      null,
      h(
        "button",
        {
          type: "button",
          className: "point-pick-candidate",
          "data-icao24": c.marker.icao24,
          "aria-label": `Select ${name}, ${km} kilometres away`,
          onClick: () => choose(c.marker),
        },
        h("span", { className: "point-pick-callsign" }, name),
        h("span", { className: "point-pick-distance" }, `${km} km`),
      ),
    );
  }

  /** Rebuilds the list only when the planes or their rounded distances changed. */
  function renderList(candidates: Candidate[]): void {
    const key = candidates.map((c) => `${c.marker.icao24}:${Math.round(c.distanceKm)}`).join(",");
    if (key === lastKey) return;
    lastKey = key;
    clear(list);
    for (const c of candidates) list.appendChild(candidateItem(c));
  }

  function render(): void {
    if (!overlay) return;
    headingOut.textContent = heading == null ? "Heading —" : `Heading ${Math.round(heading) % 360}°`;
    const { message, candidates } = pickState();
    status.textContent = [message, cameraNote].filter(Boolean).join(" ");
    renderList(candidates);
  }

  function open(): void {
    if (overlay) return;
    cameraNote = orientationNote = geoNote = "";
    heading = null;
    lastKey = "";
    video = h("video", { className: "point-pick-video", "aria-hidden": "true", muted: true, autoplay: true, playsinline: true });
    video.muted = true;
    video.hidden = true;
    headingOut = h("p", { className: "point-pick-heading" });
    status = h("p", { className: "point-pick-status", role: "status", "aria-live": "polite" });
    list = h("ul", { className: "point-pick-list", "aria-label": "Aircraft where you point" });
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
        h("p", { className: "point-pick-note" }, `A phone compass is rough: these are the planes within ±${CONE_DEG}° of where you point. Nothing leaves your phone.`),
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
