/**
 * Which way the phone's camera points, from DeviceOrientation events, at any
 * tilt. Pure: no DOM, no clock; callers pass the event's fields and a time.
 *
 * Android's `deviceorientationabsolute` angles are earth-referenced, so
 * projecting the camera axis onto the horizon is all it takes.
 *
 * iOS is different. WebKit (platform/ios/WebCoreMotionManager.mm) passes on:
 *  - alpha/beta/gamma to the W3C conventions, gravity-referenced and gyro-smooth
 *    but with an arbitrary zero for alpha (CMMotionManager's default frame);
 *  - webkitCompassHeading = CLHeading.magneticHeading, which describes the
 *    phone's TOP EDGE, not the camera, in the device's own portrait frame
 *    whatever the screen rotation.
 * Held upright the top edge points at the sky: its direction along the ground
 * is undefined at vertical, and once the camera rises above the horizon the top
 * edge leans back over the user, 180° from the camera. In landscape it is 90°
 * from the camera. So the compass value is never used as the heading: while
 * the top edge is near enough level it only tells us where alpha's zero lies,
 * and the heading is the camera axis turned by that offset.
 */

const RAD = Math.PI / 180;
const norm360 = (deg: number): number => ((deg % 360) + 360) % 360;
/** Signed shortest turn from `from` to `to`, degrees in [-180, 180). */
export const turnDeg = (from: number, to: number): number => norm360(to - from + 180) - 180;

export interface OrientationReading {
  alpha: number | null;
  beta: number | null;
  gamma: number | null;
  /** alpha is earth-referenced (Android's deviceorientationabsolute). */
  absolute: boolean;
  /** iOS webkitCompassHeading / webkitCompassAccuracy; a negative accuracy means "no heading". */
  compass?: number;
  compassAccuracy?: number;
}

/**
 * Which way the back of the phone (the camera) points, degrees clockwise from
 * alpha's zero. The W3C DeviceOrientation spec's compass-heading example: it
 * projects the device's -z axis onto the horizon.
 */
export function headingFromAngles(alpha: number, beta: number, gamma: number): number {
  const a = alpha * RAD;
  const b = beta * RAD;
  const g = gamma * RAD;
  const vx = -Math.cos(a) * Math.sin(g) - Math.sin(a) * Math.sin(b) * Math.cos(g);
  const vy = -Math.sin(a) * Math.sin(g) + Math.cos(a) * Math.sin(b) * Math.cos(g);
  // Lying flat the camera points at the ground: fall back to the top edge.
  if (Math.hypot(vx, vy) < 0.1) return norm360(-alpha);
  return norm360(Math.atan2(vx, vy) / RAD);
}

/** The camera's angle above (+) or below (-) the horizon, degrees. */
export function elevationFromAngles(beta: number, gamma: number): number {
  return -Math.asin(Math.max(-1, Math.min(1, Math.cos(beta * RAD) * Math.cos(gamma * RAD)))) / RAD;
}

/** Top edge at least this level (cos of its tilt; about 60°): the compass value is trusted. */
const TOP_EDGE_LEVEL = 0.5;
/** ... and at least this level (about 80°) to start from when there is nothing better yet. */
const TOP_EDGE_START = 0.17;
/** A steep reading may only nudge the calibration, never move it further than this. */
const STEEP_GATE_DEG = 40;
/** Time constants: the compass jitters but alpha does not, so only the offset is smoothed and turning has no lag. */
const TRUSTED_TAU_MS = 1_000;
const STEEP_TAU_MS = 4_000;
/**
 * The compass may still be far off when it starts, and the phone may go up before it has settled.
 * So a calibration with less than this much level time behind it is checked against the steep
 * readings, and dropped when they point somewhere else, all the same way, for STEEP_DISAGREE_MS
 * without one that agrees in between. That is long on purpose: metal nearby (a car, a window frame)
 * bends the compass in the same way, but usually passes, and a good heading must outlast it.
 */
const SETTLED_MS = 3_000;
const STEEP_DISAGREE_MS = 8_000;
/** Readings this close are the same direction; a compass that is only noise does not stay within it. */
const SAME_WAY_DEG = 20;
/** Android's angles are fused already; this only takes the last shimmer out. */
const ANDROID_TAU_MS = 100;
/** Events stop when the page is hidden, and iOS may pick a new zero for alpha: start over. */
const GAP_MS = 2_000;

export interface CameraHeading {
  update(r: OrientationReading, atMs: number): void;
  /** Degrees clockwise from north; null until it is known. */
  heading(): number | null;
  /** Degrees above the horizon; 0 until it is known. */
  elevation(): number;
  /** The angles arrive, but the phone has been too upright for the compass to say which way is north. */
  needsLevelling(): boolean;
}

/** How long a direction has held still. */
interface Held {
  at: number;
  ms: number;
}
const hold = (held: Held | null, at: number, dt: number): Held => (held && Math.abs(turnDeg(held.at, at)) <= SAME_WAY_DEG ? { at: held.at, ms: held.ms + dt } : { at, ms: 0 });

export function createCameraHeading(): CameraHeading {
  let heading: number | null = null;
  let elevation = 0;
  /** Degrees to add to an alpha-frame direction to get a compass direction (iOS). */
  let offset: number | null = null;
  let offsetTrusted = false;
  let levelMs = 0;
  /** What the steep readings say instead of `offset`, by either reading of the compass value. */
  let steepTop: Held | null = null;
  let steepCamera: Held | null = null;
  /** The last calibration the steep readings overruled. */
  let dropped: number | null = null;
  let levelling = false;
  let lastAt: number | null = null;

  const eased = (from: number, to: number, dt: number, tau: number): number => norm360(from + turnDeg(from, to) * (1 - Math.exp(-dt / tau)));

  function forgetSteep(): void {
    steepTop = null;
    steepCamera = null;
  }

  function dropOffset(): void {
    dropped = offset;
    offset = null;
    offsetTrusted = false;
    levelMs = 0;
    forgetSteep();
  }

  /** A steep reading that is far from the calibration. Noise and passing trouble do not hold still for long. */
  function disagree(fromTop: number, fromCamera: number, dt: number): void {
    if (levelMs >= SETTLED_MS) return;
    steepTop = hold(steepTop, fromTop, dt);
    steepCamera = hold(steepCamera, fromCamera, dt);
    if (Math.max(steepTop.ms, steepCamera.ms) >= STEEP_DISAGREE_MS) dropOffset();
  }

  function calibrate(compass: number, alpha: number, beta: number, camera: number, dt: number): void {
    const level = Math.cos(beta * RAD);
    // The top edge's own direction along the ground, in alpha's frame.
    const fromTop = norm360(compass - (level >= 0 ? -alpha : 180 - alpha));
    if (level >= TOP_EDGE_LEVEL) {
      offset = offset == null || !offsetTrusted ? fromTop : eased(offset, fromTop, dt, TRUSTED_TAU_MS);
      offsetTrusted = true;
      levelMs += dt;
      // Levelled again and the same answer: it is the steep readings that are wrong.
      if (dropped != null && Math.abs(turnDeg(dropped, offset)) <= STEEP_GATE_DEG) levelMs = SETTLED_MS;
      forgetSteep();
      return;
    }
    // Upright, or the camera above the horizon. Apple does not document whether
    // the value still follows the top edge here or the camera; below the horizon
    // the two agree.
    const fromCamera = norm360(compass - camera);
    if (!offsetTrusted && level >= TOP_EDGE_START && Math.abs(turnDeg(fromTop, fromCamera)) < 30) {
      offset = fromTop;
      forgetSteep();
      return;
    }
    if (offset == null) return;
    const known = offset;
    const near = Math.abs(turnDeg(known, fromTop)) <= Math.abs(turnDeg(known, fromCamera)) ? fromTop : fromCamera;
    if (Math.abs(turnDeg(known, near)) > STEEP_GATE_DEG) {
      disagree(fromTop, fromCamera, dt);
      return;
    }
    forgetSteep();
    if (offsetTrusted) offset = eased(known, near, dt, STEEP_TAU_MS);
  }

  function updateIos(compass: number, r: OrientationReading, dt: number): void {
    if (r.alpha == null || r.beta == null || r.gamma == null) {
      heading = norm360(compass); // no angles to correct with: better than nothing
      return;
    }
    const camera = headingFromAngles(r.alpha, r.beta, r.gamma);
    // "No heading" arrives as 0 with accuracy -1, not as a missing value.
    if (!(r.compassAccuracy != null && r.compassAccuracy < 0)) calibrate(compass, r.alpha, r.beta, camera, dt);
    heading = offset == null ? null : norm360(camera + offset);
    levelling = offset == null;
  }

  return {
    update(r, atMs) {
      const ios = typeof r.compass === "number" && Number.isFinite(r.compass);
      if (!ios && !(r.absolute && r.alpha != null)) return;
      const dt = lastAt == null ? 0 : Math.max(0, atMs - lastAt);
      lastAt = atMs;
      if (dt > GAP_MS) {
        dropOffset();
        dropped = null; // it was in the old alpha's frame
      }
      if (r.beta != null && r.gamma != null) elevation = elevationFromAngles(r.beta, r.gamma);
      if (ios) {
        updateIos(r.compass as number, r, dt);
        return;
      }
      const next = headingFromAngles(r.alpha as number, r.beta ?? 0, r.gamma ?? 0);
      heading = heading == null ? next : eased(heading, next, dt, ANDROID_TAU_MS);
    },
    heading: () => heading,
    elevation: () => elevation,
    needsLevelling: () => levelling,
  };
}
