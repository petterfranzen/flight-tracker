/**
 * A phone in the hand, as its orientation sensors report it. Angles come from
 * the rotation matrix the way WebKit derives them (WebCoreMotionManager.mm), so
 * they follow the W3C conventions through vertical and beyond.
 */
export interface Phone {
  /** Compass direction of the camera, degrees. */
  azimuth: number;
  /** Camera above (+) or below (-) the horizon, degrees. -90 is lying flat, screen up. */
  elevation: number;
  /** Screen turned clockwise as the user sees it; 90 is landscape. */
  roll?: number;
  /** Compass direction where alpha reads 0: iOS picks it arbitrarily, Android's is north. */
  alphaZero?: number;
}

type Vec = [number, number, number];
const RAD = Math.PI / 180;

/** The device's x (right), y (top) and z (out of the screen) axes, as east-north-up vectors. */
function axes({ azimuth, elevation, roll = 0 }: Phone): { x: Vec; y: Vec; z: Vec } {
  const [a, e, r] = [azimuth * RAD, elevation * RAD, roll * RAD];
  const right: Vec = [Math.cos(a), -Math.sin(a), 0];
  const top: Vec = [-Math.sin(e) * Math.sin(a), -Math.sin(e) * Math.cos(a), Math.cos(e)];
  const mix = (p: Vec, q: Vec, s: number, t: number): Vec => [p[0] * s + q[0] * t, p[1] * s + q[1] * t, p[2] * s + q[2] * t];
  return {
    x: mix(right, top, Math.cos(r), -Math.sin(r)),
    y: mix(right, top, Math.sin(r), Math.cos(r)),
    z: [-Math.cos(e) * Math.sin(a), -Math.cos(e) * Math.cos(a), -Math.sin(e)],
  };
}

export function phoneAngles(phone: Phone): { alpha: number; beta: number; gamma: number } {
  // alpha turns counterclockwise from its zero, so shift the world instead of the angle.
  const { x, y, z } = axes({ ...phone, azimuth: phone.azimuth - (phone.alphaZero ?? 0) });
  // Exactly upright: alpha and gamma turn about the same axis, so WebKit gives it all to alpha.
  if (Math.hypot(z[2], x[2]) < 1e-9) return { alpha: (Math.atan2(x[1], x[0]) / RAD + 360) % 360, beta: y[2] > 0 ? 90 : -90, gamma: 0 };
  const front = z[2] >= 0;
  const alpha = front ? Math.atan2(-y[0], y[1]) : Math.atan2(y[0], -y[1]);
  let beta = Math.asin(Math.max(-1, Math.min(1, y[2])));
  if (!front) beta = beta >= 0 ? Math.PI - beta : -Math.PI - beta;
  const gamma = front ? Math.atan2(-x[2], z[2]) : Math.atan2(x[2], -z[2]);
  return { alpha: (alpha / RAD + 360) % 360, beta: beta / RAD, gamma: gamma / RAD };
}

/** The compass direction of the phone's top edge along the ground: what CLHeading documents. */
export function topEdgeHeading(phone: Phone): number {
  const { y } = axes(phone);
  return (Math.atan2(y[0], y[1]) / RAD + 360) % 360;
}
