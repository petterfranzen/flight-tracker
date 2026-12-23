import { expect, test } from "@playwright/test";
import { coversUser, MAX_CANDIDATES, nearbyPlanes, rankCandidates } from "../src/ui/pointPick";
import type { LiveMarker } from "../src/types/flight";

/** Which planes "Point at a plane" lists, and in what order. Pure functions, no page. */
const USER = { lat: 59.35, lon: 17.94 };
const NOW = Date.parse("2026-01-01T12:00:00Z");
const RAD = Math.PI / 180;

/** The point `km` from `from` on `bearing`. */
function go(from: { lat: number; lon: number }, bearing: number, km: number): { lat: number; lon: number } {
  return { lat: from.lat + (km * Math.cos(bearing * RAD)) / 111.2, lon: from.lon + (km * Math.sin(bearing * RAD)) / (111.2 * Math.cos(from.lat * RAD)) };
}

function marker(icao24: string, at: { lat: number; lon: number }, ageS: number, over: Partial<LiveMarker> = {}): LiveMarker {
  return { icao24, callsign: icao24, observedAt: new Date(NOW - ageS * 1000).toISOString(), latitude: at.lat, longitude: at.lon, headingDeg: 0, onGround: false, state: ageS > 60 ? "COVERAGE_LOST" : "LIVE", ...over };
}

const ids = (list: { marker: LiveMarker }[]): string[] => list.map((c) => c.marker.icao24);

test("a landing plane 3-8 km away with a 30-90 s old report is listed first, with the compass 20° off", () => {
  for (const km of [3, 5, 8]) {
    for (const ageS of [30, 60, 90]) {
      for (const track of [0, 45, 90, 180, 270]) {
        for (const error of [-20, 0, 20]) {
          const bearing = 290;
          const now = go(USER, bearing, km);
          // 70 m/s along its track since the report, so up to 6.3 km from where it reported.
          const reported = go(now, track + 180, 0.07 * ageS);
          const list = rankCandidates([marker("lander", reported, ageS, { headingDeg: track }), marker("cruise", go(USER, bearing + 5, 45), 0)], USER, bearing + error, NOW, 5);
          expect(ids(list)[0], `${km} km, ${ageS} s, track ${track}, compass ${error}`).toBe("lander");
        }
      }
    }
  }
});

test("the server's estimate for now counts as well as the raw report", () => {
  // Same 90 s old report, but the marker already sits where the plane is.
  expect(ids(rankCandidates([marker("lander", go(USER, 290, 5), 90, { headingDeg: 190 })], USER, 290, NOW))).toEqual(["lander"]);
});

test("a plane behind the user is never a match", () => {
  for (const ageS of [0, 30, 90]) {
    // Flying away, or straight across far enough out not to come round.
    const behind = [marker("away", go(USER, 110, 5), ageS, { headingDeg: 110 }), marker("notrack", go(USER, 110, 15), ageS, { headingDeg: null })];
    for (const error of [-20, 0, 20]) expect(rankCandidates(behind, USER, 290 + error, NOW, 5)).toEqual([]);
    expect(nearbyPlanes(behind, USER, 290, NOW)).toEqual([]);
  }
});

test("in line beats off to the side, near beats far, known beats guessed", () => {
  const rank = (...list: LiveMarker[]) => ids(rankCandidates(list, USER, 90, NOW));
  expect(rank(marker("side", go(USER, 108, 10), 0), marker("line", go(USER, 91, 10), 0))).toEqual(["line", "side"]);
  expect(rank(marker("far", go(USER, 90, 45), 0), marker("near", go(USER, 95, 6), 0))).toEqual(["near", "far"]);
  expect(rank(marker("guess", go(USER, 90, 10), 120, { headingDeg: 0 }), marker("known", go(USER, 92, 10), 0))).toEqual(["known", "guess"]);
});

test("leaves out planes on the ground, too old, too far, and undated; keeps a landing only inferred", () => {
  const at = go(USER, 90, 10);
  const drop = [
    marker("ground", at, 0, { state: "ON_GROUND", onGround: true }),
    marker("frameground", at, 0, { state: undefined, onGround: true }),
    marker("landed", at, 0, { state: "LANDED_CONFIRMED" }),
    marker("gate", at, 0, { state: "AT_GATE" }),
    marker("old", at, 200),
    marker("far", go(USER, 90, 55), 0),
    marker("undated", at, 0, { observedAt: "" }),
  ];
  expect(rankCandidates(drop, USER, 90, NOW)).toEqual([]);
  expect(nearbyPlanes(drop, USER, null, NOW)).toEqual([]);
  expect(ids(rankCandidates([marker("inferred", at, 100, { state: "LANDED_INFERRED" })], USER, 90, NOW))).toEqual(["inferred"]);
});

test("a plane held twice is listed once, and the list is capped", () => {
  const twice = marker("twice", go(USER, 90, 10), 0);
  expect(rankCandidates([twice, twice], USER, 90, NOW)).toHaveLength(1);
  const many = Array.from({ length: 9 }, (_, i) => marker(`p${i}`, go(USER, 86 + i, 10), 0));
  expect(rankCandidates(many, USER, 90, NOW)).toHaveLength(MAX_CANDIDATES);
});

test("nearby planes come nearest first, with a signed turn", () => {
  const list = nearbyPlanes([marker("right", go(USER, 60, 20), 0), marker("left", go(USER, 290, 8), 0), marker("behind", go(USER, 180, 2), 0)], USER, 0, NOW);
  expect(ids(list)).toEqual(["left", "right"]);
  expect(list[0].offDeg).toBeCloseTo(-70, 0);
  expect(list[1].offDeg).toBeCloseTo(60, 0);
  expect(ids(nearbyPlanes([marker("behind", go(USER, 180, 2), 0)], USER, null, NOW)), "any direction without a heading").toEqual(["behind"]);
});

test("the map covers the user only when zoomed in around them", () => {
  const around = { latMin: 59, latMax: 59.7, lonMin: 17, lonMax: 19 };
  expect(coversUser(around, USER)).toBe(true);
  expect(coversUser(null, USER), "zoomed out: the overview is thinned").toBe(false);
  expect(coversUser({ ...around, lonMin: 17.9 }, USER), "user at the edge").toBe(false);
});
