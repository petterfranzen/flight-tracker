import { expect, test } from "@playwright/test";
import { opensFillWindow, replaceWithSnapshot, selectedPosFrom } from "../src/map/liveSnapshot";
import type { AsOfMarker } from "../src/map/asOf";
import type { SelectedPosition } from "../src/types/flight";

// Pure tests for the pieces of applying a /live snapshot (map/liveSnapshot.ts).

const T = "2026-01-01T12:00:00Z";

function marker(icao24: string, o: { asOf: number; observedAt?: string; lat?: number }): AsOfMarker {
  return {
    icao24,
    callsign: icao24.toUpperCase(),
    observedAt: o.observedAt ?? T,
    latitude: o.lat ?? 59.65,
    longitude: 17.93,
    headingDeg: 0,
    asOf: o.asOf,
  };
}

test("only a view change that lands a real set opens the fill window", () => {
  expect(opensFillWindow(true, true, 5, 5)).toBe(true);
  expect(opensFillWindow(false, true, 50, 5)).toBe(false); // the opening view
  expect(opensFillWindow(true, false, 50, 5)).toBe(false); // a refresh of the same view
  expect(opensFillWindow(true, true, 4, 5)).toBe(false); // a sparse snapshot
  expect(opensFillWindow(true, true, 0, 0)).toBe(true);
});

test("the snapshot replaces the drawn set, keeping the newer of each plane", () => {
  const positions = new Map<string, AsOfMarker>([
    ["aaa", marker("aaa", { asOf: 200, observedAt: "2026-01-01T12:00:05Z" })], // drawn later than the snapshot's
    ["bbb", marker("bbb", { asOf: 100 })],
    ["gone", marker("gone", { asOf: 100 })],
  ]);
  const same = positions;
  const fresherB = marker("bbb", { asOf: 150, observedAt: "2026-01-01T12:00:10Z" });
  const staleA = marker("aaa", { asOf: 150, observedAt: "2026-01-01T12:00:00Z" });
  replaceWithSnapshot(positions, [staleA, fresherB, marker("ccc", { asOf: 150 })], undefined);
  expect(positions).toBe(same); // mutated in place
  expect([...positions.keys()].sort()).toEqual(["aaa", "bbb", "ccc"]);
  expect(positions.get("aaa")?.asOf).toBe(200);
  expect(positions.get("bbb")).toBe(fresherB);
});

test("the kept (selected) plane stays when the snapshot lacks it, and yields to it when not", () => {
  const sel = marker("sel", { asOf: 100 });
  const positions = new Map<string, AsOfMarker>([["sel", sel]]);
  replaceWithSnapshot(positions, [marker("other", { asOf: 150 })], sel);
  expect(positions.get("sel")).toBe(sel);

  const fresher = marker("sel", { asOf: 300, observedAt: "2026-01-01T12:01:00Z" });
  replaceWithSnapshot(positions, [fresher], sel);
  expect(positions.get("sel")).toBe(fresher);
  expect(positions.size).toBe(1);
});

test("the selected position takes the snapshot's marker fields over what was known", () => {
  const current = marker("sel", { asOf: 300, lat: 60 });
  const fresh = selectedPosFrom(null, current);
  expect(fresh).toMatchObject({ icao24: "sel", latitude: 60, altitudeM: null, velocityMs: null, verticalRateMs: null });

  const prev: SelectedPosition = { ...marker("sel", { asOf: 100, lat: 59 }), altitudeM: 10_000, velocityMs: 230, verticalRateMs: -2, onGround: false };
  expect(selectedPosFrom(prev, current)).toMatchObject({ latitude: 60, altitudeM: 10_000, velocityMs: 230, verticalRateMs: -2, onGround: false });
});
