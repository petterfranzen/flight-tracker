import { expect, test } from "@playwright/test";
import { createCameraHeading, elevationFromAngles, headingFromAngles, turnDeg, type CameraHeading } from "../src/ui/cameraHeading";
import { phoneAngles, topEdgeHeading, type Phone } from "./phoneSensors";

/**
 * The camera's direction from realistic sensor sequences (ui/cameraHeading.ts).
 * No page: pure functions. What an iPhone's compass value does near vertical is
 * not documented, so the iOS runs are repeated for every plausible behaviour:
 * it follows the top edge (as documented for a level phone), it follows the
 * camera once the phone is upright, or it is noise there.
 */
const ALPHA_ZERO = 217;
const STEP_MS = 16;
const off = (a: number | null, b: number): number => (a == null ? 999 : Math.abs(turnDeg(a, b)));

type Compass = (phone: Phone, tick: number) => number;
const upright = (p: Phone): boolean => p.elevation > -25;
const COMPASSES: Record<string, Compass> = {
  "follows the top edge": (p) => topEdgeHeading(p),
  "follows the camera when upright": (p) => (upright(p) ? p.azimuth : topEdgeHeading(p)),
  "is noise when upright": (p, i) => (upright(p) ? (i * 137.5) % 360 : topEdgeHeading(p)),
};

/** Moves from one pose to the next, feeding the sensor events in between; returns the time reached. */
function move(cam: CameraHeading, from: Phone, to: Phone, ms: number, startMs: number, reading: (p: Phone, tick: number) => Parameters<CameraHeading["update"]>[0], check?: (p: Phone) => void): number {
  const ticks = Math.ceil(ms / STEP_MS);
  for (let i = 1; i <= ticks; i++) {
    const f = i / ticks;
    const lerp = (a: number, b: number) => a + (b - a) * f;
    const p = { ...to, azimuth: lerp(from.azimuth, to.azimuth), elevation: lerp(from.elevation, to.elevation), roll: lerp(from.roll ?? 0, to.roll ?? 0) };
    cam.update(reading(p, i), startMs + i * STEP_MS);
    check?.(p);
  }
  return startMs + ticks * STEP_MS;
}

const ios =
  (compass: Compass, error = 0) =>
  (p: Phone, i: number) => ({ ...phoneAngles({ ...p, alphaZero: ALPHA_ZERO }), absolute: false, compass: (compass(p, i) + error + Math.sin(i) * 3 + 360) % 360, compassAccuracy: 15 });
const android =
  (error = 0) =>
  (p: Phone, i: number) => ({ ...phoneAngles({ ...p, azimuth: p.azimuth + error + Math.sin(i) * 2 }), absolute: true });

test("the simulated phone matches the W3C examples", () => {
  const flat = phoneAngles({ azimuth: 0, elevation: -90 });
  expect(flat.beta).toBeCloseTo(0, 6);
  expect(phoneAngles({ azimuth: 90, elevation: -30 })).toEqual({ alpha: expect.closeTo(270, 6), beta: expect.closeTo(60, 6), gamma: expect.closeTo(0, 6) });
  expect(phoneAngles({ azimuth: 0, elevation: 20 }).beta).toBeCloseTo(110, 6);
  // The bug: with the camera above the horizon the top edge points the other way.
  expect(topEdgeHeading({ azimuth: 290, elevation: 6 })).toBeCloseTo(110, 6);
  expect(topEdgeHeading({ azimuth: 290, elevation: -20 })).toBeCloseTo(290, 6);
});

test("the camera axis holds at every tilt and roll", () => {
  for (const azimuth of [0, 75, 180, 290, 359]) {
    for (const elevation of [-80, -45, -10, -1, 1, 6, 30, 60, 80]) {
      for (const roll of [-90, -20, 0, 20, 90]) {
        const { alpha, beta, gamma } = phoneAngles({ azimuth, elevation, roll });
        expect(off(headingFromAngles(alpha, beta, gamma), azimuth), `${azimuth}/${elevation}/${roll}`).toBeLessThan(0.01);
        expect(elevationFromAngles(beta, gamma)).toBeCloseTo(elevation, 4);
      }
    }
  }
});

for (const [name, compass] of Object.entries(COMPASSES)) {
  for (const error of [-20, 0, 20]) {
    test(`iOS: raised from reading angle to well above the horizon, compass ${error}° off, value ${name}`, () => {
      const cam = createCameraHeading();
      const read = ios(compass, error);
      const within = (p: Phone) => expect(off(cam.heading(), p.azimuth + error), `at elevation ${p.elevation.toFixed(0)}°`).toBeLessThan(10);
      let t = move(cam, { azimuth: 250, elevation: -60 }, { azimuth: 250, elevation: -50 }, 500, 0, read, within);
      t = move(cam, { azimuth: 250, elevation: -50 }, { azimuth: 290, elevation: 5 }, 800, t, read, within);
      t = move(cam, { azimuth: 290, elevation: 5 }, { azimuth: 290, elevation: 5 }, 10_000, t, read, within);
      t = move(cam, { azimuth: 290, elevation: 5 }, { azimuth: 290, elevation: 70 }, 1_000, t, read, within);
      move(cam, { azimuth: 290, elevation: 70 }, { azimuth: 200, elevation: -80 }, 1_500, t, read, within);
    });
  }
}

/** A compass that reads `error`° wrong until `settledAt` (ms since it started), then right. */
const settling = (compass: Compass, error: number, settledAt: number): Compass => {
  let events = 0;
  return (p, i) => compass(p, i) + (++events * STEP_MS < settledAt ? error : 0);
};
const READING: Phone = { azimuth: 250, elevation: -50 };
const RAISED: Phone = { azimuth: 290, elevation: 6 };

for (const name of ["follows the top edge", "follows the camera when upright"]) {
  for (const error of [-130, -90, -60, 60, 90, 130]) {
    test(`iOS: raised at once while the compass was still ${error}° off, value ${name}: the wrong heading is dropped, and right after levelling`, () => {
      const cam = createCameraHeading();
      // Settles only 5 s in, well after the phone went up.
      const read = ios(settling(COMPASSES[name], error, 5_000));
      let t = move(cam, READING, RAISED, 600, 0, read);
      t = move(cam, RAISED, RAISED, 13_500, t, read);
      expect(cam.heading()).toBeNull();
      expect(cam.needsLevelling()).toBe(true);
      const within = (p: Phone) => expect(off(cam.heading(), p.azimuth), `at elevation ${p.elevation.toFixed(0)}°`).toBeLessThan(10);
      t = move(cam, RAISED, READING, 600, t, read);
      t = move(cam, READING, RAISED, 600, t, read, within);
      move(cam, RAISED, RAISED, 10_000, t, read, within);
    });
  }
}

test("iOS: raised only a little while the compass was still off, it corrects itself without asking", () => {
  const cam = createCameraHeading();
  const read = ios(settling(COMPASSES["follows the top edge"], 90, 2_000));
  const low = { azimuth: 290, elevation: -15 };
  let t = move(cam, READING, low, 600, 0, read);
  t = move(cam, low, low, 10_500, t, read);
  move(cam, low, low, 1_000, t, read, () => expect(off(cam.heading(), 290)).toBeLessThan(10));
});

test("iOS: a heading that had time to settle is kept when the compass goes wrong upright", () => {
  const cam = createCameraHeading();
  const read = ios((p) => (upright(p) ? p.azimuth + 80 : topEdgeHeading(p)));
  let t = move(cam, READING, READING, 4_000, 0, read);
  const within = (p: Phone) => expect(off(cam.heading(), p.azimuth)).toBeLessThan(10);
  t = move(cam, READING, RAISED, 600, t, read, within);
  move(cam, RAISED, RAISED, 10_000, t, read, within);
});

test("iOS: a compass that is always wrong upright asks for levelling once, not again and again", () => {
  const cam = createCameraHeading();
  const read = ios((p) => (upright(p) ? p.azimuth + 80 : topEdgeHeading(p)));
  let t = move(cam, READING, RAISED, 600, 0, read);
  t = move(cam, RAISED, RAISED, 10_000, t, read);
  expect(cam.heading()).toBeNull();
  t = move(cam, RAISED, READING, 600, t, read);
  t = move(cam, READING, RAISED, 600, t, read);
  move(cam, RAISED, RAISED, 20_000, t, read, (p) => expect(off(cam.heading(), p.azimuth)).toBeLessThan(10));
});

/** A compass that metal nearby bends by `error`° during the given spells (ms since the phone went up). */
const bent = (compass: Compass, error: number, spells: [number, number][]) => {
  let raisedTicks = 0;
  return ios((p, i) => {
    const at = upright(p) ? ++raisedTicks * STEP_MS : -1;
    return compass(p, i) + (spells.some(([from, to]) => at >= from && at < to) ? error : 0);
  });
};
for (const name of ["follows the top edge", "follows the camera when upright"]) {
  for (const error of [-130, -90, -45, 45, 90, 130, 180]) {
    test(`iOS: raised after 1 s, a right heading outlasts a compass bent by ${error}° for 7 s, again and again, value ${name}`, () => {
      const cam = createCameraHeading();
      const read = bent(COMPASSES[name], error, [[2_000, 9_000], [9_500, 16_500], [17_000, 24_000]]);
      const within = (p: Phone) => expect(off(cam.heading(), p.azimuth)).toBeLessThan(10);
      let t = move(cam, READING, READING, 1_000, 0, read, within);
      t = move(cam, READING, RAISED, 600, t, read, within);
      move(cam, RAISED, RAISED, 30_000, t, read, within);
    });
  }
}

test("iOS: turned to landscape while pointing", () => {
  const cam = createCameraHeading();
  const read = ios(COMPASSES["follows the top edge"]);
  const within = (p: Phone) => expect(off(cam.heading(), p.azimuth), `roll ${p.roll}`).toBeLessThan(10);
  let t = move(cam, { azimuth: 90, elevation: -50 }, { azimuth: 90, elevation: 5 }, 1_000, 0, read, within);
  t = move(cam, { azimuth: 90, elevation: 5 }, { azimuth: 90, elevation: 5, roll: 90 }, 700, t, read, within);
  move(cam, { azimuth: 90, elevation: 5, roll: 90 }, { azimuth: 140, elevation: 5, roll: 90 }, 3_000, t, read, within);
});

test("iOS: started upright above the horizon, it asks for a level phone instead of guessing 180° wrong", () => {
  for (const compass of Object.values(COMPASSES)) {
    const cam = createCameraHeading();
    const read = ios(compass);
    let t = move(cam, { azimuth: 290, elevation: 6 }, { azimuth: 290, elevation: 6 }, 1_000, 0, read);
    expect(cam.heading()).toBeNull();
    expect(cam.needsLevelling()).toBe(true);
    t = move(cam, { azimuth: 290, elevation: 6 }, { azimuth: 290, elevation: -50 }, 400, t, read);
    move(cam, { azimuth: 290, elevation: -50 }, { azimuth: 290, elevation: 6 }, 400, t, read);
    expect(off(cam.heading(), 290)).toBeLessThan(10);
    expect(cam.needsLevelling()).toBe(false);
  }
});

test("iOS: a heading with negative accuracy is no heading", () => {
  const cam = createCameraHeading();
  const angles = phoneAngles({ azimuth: 120, elevation: -50, alphaZero: ALPHA_ZERO });
  cam.update({ ...angles, absolute: false, compass: 0, compassAccuracy: -1 }, 0);
  expect(cam.heading()).toBeNull();
  cam.update({ ...angles, absolute: false, compass: 120, compassAccuracy: 20 }, 16);
  expect(off(cam.heading(), 120)).toBeLessThan(0.01);
});

test("iOS: a new alpha zero after the page was hidden is picked up", () => {
  const cam = createCameraHeading();
  const pose = { azimuth: 30, elevation: -50 };
  cam.update({ ...phoneAngles({ ...pose, alphaZero: 10 }), absolute: false, compass: 30, compassAccuracy: 10 }, 0);
  cam.update({ ...phoneAngles({ ...pose, alphaZero: 200 }), absolute: false, compass: 30, compassAccuracy: 10 }, 30_000);
  expect(off(cam.heading(), 30)).toBeLessThan(0.01);
});

for (const error of [-20, 0, 20]) {
  test(`Android: from pointing down to well above the horizon, compass ${error}° off`, () => {
    const cam = createCameraHeading();
    const read = android(error);
    const within = (p: Phone) => expect(off(cam.heading(), p.azimuth + error), `at elevation ${p.elevation.toFixed(0)}°`).toBeLessThan(10);
    let t = move(cam, { azimuth: 250, elevation: -85 }, { azimuth: 290, elevation: 5 }, 1_000, 0, read, within);
    t = move(cam, { azimuth: 290, elevation: 5 }, { azimuth: 290, elevation: 75 }, 1_000, t, read, within);
    move(cam, { azimuth: 290, elevation: 75 }, { azimuth: 350, elevation: 5, roll: 90 }, 1_500, t, read, within);
  });
}

test("a relative alpha without a compass value is ignored", () => {
  const cam = createCameraHeading();
  cam.update({ alpha: 10, beta: 90, gamma: 0, absolute: false }, 0);
  expect(cam.heading()).toBeNull();
});
