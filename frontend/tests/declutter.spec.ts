import { expect, test, type Page } from "@playwright/test";
import { newDeclutterMemory, pickNonOverlapping, type Candidate } from "../src/map/declutter";
import { freezeClock, mockFlightApi, planeLayerIds, renderedPlanes, setMapView, trackRequests, waitForMapReady, withMap } from "./helpers";

// No clustering: planes are big, and where two would overlap on screen only the
// first discovered one is drawn (map/declutter.ts). Discovery order is the
// order the map first saw them in: the order of the server's list.

const BASE = { lat: 59.65, lon: 17.93 };
const minutesAgo = (m: number) => new Date(Date.now() - m * 60_000).toISOString();

interface Opts {
  onGround?: boolean;
  ageMinutes?: number;
}
type LatLon = { lat: number; lon: number };
const plane = (icao24: string, callsign: string, at: LatLon, o: Opts = {}) => ({
  icao24,
  callsign,
  observedAt: minutesAgo(o.ageMinutes ?? 1),
  latitude: at.lat,
  longitude: at.lon,
  headingDeg: 90,
  onGround: o.onGround ?? false,
});

/** `cols` x rows planes on a lattice 0.35° of longitude by 0.15° of latitude apart: 64 x 54 px at z8, clear of each other. */
function lattice(prefix: string, n: number, cols: number, o: Opts = {}) {
  return Array.from({ length: n }, (_, i) =>
    plane(`${prefix}${i.toString(16).padStart(5, "0")}`, `${prefix.toUpperCase()}${i}`, { lat: BASE.lat - 0.7 + Math.floor(i / cols) * 0.15, lon: BASE.lon - 2 + (i % cols) * 0.35 }, o),
  );
}

/** Whether `pt` lies more than `inset` px inside a `box`-sized view on every side. */
function insetContains(box: { width: number; height: number }, pt: { x: number; y: number }, inset: number): boolean {
  const inX = pt.x > inset && pt.x < box.width - inset;
  return inX && pt.y > inset && pt.y < box.height - inset;
}

async function serve(page: Page, list: ReturnType<typeof plane>[], zoom = 8, frozen = false) {
  await mockFlightApi(page);
  await page.route(/\/api\/flights\/live(\?|$)/, (route) => route.fulfill({ json: list }));
  // A frozen clock is installed before the app boots, so its own timers (the viewport
  // debounce above all) run only when the test steps them; `frozen` is for the pan spec.
  if (frozen) await freezeClock(page);
  await page.goto("/");
  await waitForMapReady(page);
  await setMapView(page, BASE.lat, BASE.lon, zoom);
}

const labels = async (page: Page) => (await renderedPlanes(page)).map((p) => p.callsign).sort();
const count = async (page: Page) => (await renderedPlanes(page)).length;

test.describe("hiding overlapping planes", () => {
  test("planes with room around them are all drawn, parked ones included", async ({ page }) => {
    await serve(page, [...lattice("a", 20, 10), ...lattice("g", 30, 10, { onGround: true }).map((p, i) => ({ ...p, latitude: p.latitude + 1.6, longitude: p.longitude + 0.003 * i }))]);
    // 20 airborne on their lattice; the parked block is 1.6° (~580 px) north of it, on the same lattice spacing.
    await expect.poll(() => count(page), { timeout: 10_000 }).toBeGreaterThanOrEqual(20);
    await expect(page.locator(".cluster-icon")).toHaveCount(0);
  });

  test("of two overlapping planes only the first discovered is drawn", async ({ page }) => {
    await serve(
      page,
      [
        plane("aaaaaa", "FIRST", BASE),
        plane("bbbbbb", "SECOND", { lat: BASE.lat + 0.001, lon: BASE.lon + 0.001 }), // a few px away
        plane("cccccc", "ALONE", { lat: BASE.lat, lon: BASE.lon + 0.6 }), // ~110 px away: room
      ],
      9,
    );
    await expect.poll(() => count(page), { timeout: 10_000 }).toBe(2);
    expect(await labels(page)).toEqual(["ALONE", "FIRST"]);
  });

  test("a hidden plane comes back once zooming in gives it room", async ({ page }) => {
    await serve(
      page,
      [plane("aaaaaa", "FIRST", BASE), plane("bbbbbb", "SECOND", { lat: BASE.lat + 0.01, lon: BASE.lon + 0.01 })],
      9,
    );
    await expect.poll(() => count(page), { timeout: 10_000 }).toBe(1);
    await setMapView(page, BASE.lat, BASE.lon, 13);
    await expect.poll(() => count(page), { timeout: 10_000 }).toBe(2);
  });

  test("an active flight beats a parked one that was discovered first", async ({ page }) => {
    await serve(
      page,
      [plane("aaaaaa", "PARKED", BASE, { onGround: true }), plane("bbbbbb", "FLYING", { lat: BASE.lat + 0.001, lon: BASE.lon + 0.001 })],
      9,
    );
    await expect.poll(() => count(page), { timeout: 10_000 }).toBe(1);
    expect(await labels(page)).toEqual(["FLYING"]);
  });

  test("a crowded view draws as many as fit and no two overlap", async ({ page }) => {
    // 1,500 aircraft packed into ~2° x 1°: far more than fit on screen at this size.
    const crowd = Array.from({ length: 1500 }, (_, i) =>
      plane(`x${i.toString(16).padStart(5, "0")}`, `X${i}`, { lat: BASE.lat - 0.5 + ((i * 7) % 100) * 0.01, lon: BASE.lon - 1 + ((i * 13) % 100) * 0.02 }),
    );
    await serve(page, crowd, 9);
    await expect.poll(() => count(page), { timeout: 10_000 }).toBeGreaterThan(20);
    const boxes = await renderedPlanes(page);
    expect(boxes.length).toBeLessThan(400); // bounded by the screen, not by the 1,500
    for (let i = 0; i < boxes.length; i++) {
      for (let j = i + 1; j < boxes.length; j++) {
        const min = 0.7 * Math.min(boxes[i].size, boxes[j].size) - 1.5; // 1.5px: drawn positions are quantised to the tile grid
        const overlap = Math.abs(boxes[i].x - boxes[j].x) < min && Math.abs(boxes[i].y - boxes[j].y) < min;
        expect(overlap, `planes ${i} and ${j} overlap`).toBe(false);
      }
    }
  });

  test("a few arriving aircraft fade in; a big batch just appears", async ({ page }) => {
    // One fade-in animation per marker is a long task when hundreds arrive at once (see MAX_FADE_IN_BATCH).
    await serve(page, lattice("a", 20, 10));
    await expect.poll(() => count(page), { timeout: 10_000 }).toBe(20);
    expect((await renderedPlanes(page)).filter((p) => p.fadedIn)).toHaveLength(20);
  });

  test("a big batch of arriving aircraft appears without a fade-in", async ({ page }) => {
    await serve(page, lattice("a", 120, 12));
    await expect.poll(() => count(page), { timeout: 10_000 }).toBe(120);
    expect((await renderedPlanes(page)).filter((p) => p.fadedIn)).toHaveLength(0);
  });
});

test.describe("capping how many planes are drawn", () => {
  // Every render projects the candidates and re-sends the drawn set to the map: an uncapped dense
  // view (hundreds of planes; DOM markers when this was written) made zooming laggy, a phone most of all.
  const crowd = (n: number): Candidate[] =>
    Array.from({ length: n }, (_, i) => ({ icao24: `cap${i}`, x: ((i * 7919) % 12_800) / 10, y: ((i * 104_729) % 7_200) / 10, active: true }));

  test("pickNonOverlapping stops at the cap by spacing planes further apart, evenly across the screen", () => {
    const list = crowd(3_000);
    const uncapped = pickNonOverlapping(list, [], 37);
    expect(uncapped.size).toBeGreaterThan(450); // the problem: far more than a zoom step can re-place smoothly
    const capped = pickNonOverlapping(list, [], 37, 300);
    expect(capped.size).toBeLessThanOrEqual(300);
    expect(capped.size).toBeGreaterThan(200); // not thinned much below the cap
    // Evenly spread, not the first 300 in priority order clumped somewhere: every quadrant keeps planes.
    const shown = list.filter((c) => capped.has(c.icao24));
    for (const [left, top] of [[true, true], [true, false], [false, true], [false, false]]) {
      const inQuadrant = shown.filter((c) => (c.x < 640) === left && (c.y < 360) === top).length;
      expect(inQuadrant).toBeGreaterThan(40);
    }
    // And still no overlaps (the spacing only ever grows).
    for (let i = 0; i < shown.length; i++) {
      for (let j = i + 1; j < shown.length; j++) {
        expect(Math.abs(shown[i].x - shown[j].x) >= 0.7 * 37 || Math.abs(shown[i].y - shown[j].y) >= 0.7 * 37).toBe(true);
      }
    }
  });

  test("a cap that is not reached changes nothing", () => {
    const list = crowd(120);
    expect([...pickNonOverlapping(list, [], 37, 300)].sort()).toEqual([...pickNonOverlapping(list, [], 37)].sort());
  });

  test("in the app: a dense view draws at most 300 planes on a laptop, 150 on a phone", async ({ page }) => {
    const dense = Array.from({ length: 3_000 }, (_, i) =>
      plane(`d${i.toString(16).padStart(5, "0")}`, `D${i}`, { lat: BASE.lat - 1.2 + (((i * 7919) % 10_000) / 10_000) * 2.4, lon: BASE.lon - 2.5 + (((i * 104_729) % 10_000) / 10_000) * 5 }),
    );
    await serve(page, dense, 8);
    await expect.poll(() => count(page), { timeout: 10_000 }).toBeGreaterThan(100);
    expect(await count(page)).toBeLessThanOrEqual(300);

    await page.setViewportSize({ width: 400, height: 800 });
    await setMapView(page, BASE.lat, BASE.lon, 8);
    await expect.poll(() => count(page), { timeout: 10_000 }).toBeLessThanOrEqual(150);
    expect(await count(page)).toBeGreaterThan(30);
  });
});

test.describe("big planes", () => {
  test("icons are bigger than the old dart, grow gradually up to city zoom, and shrink at an airport to fit its stands", async ({ page }) => {
    await serve(page, [plane("aaaaaa", "SOLO", BASE)], 8);
    await expect.poll(() => count(page), { timeout: 10_000 }).toBe(1);
    const size = async () => (await renderedPlanes(page))[0].size;
    const sizeAt = async (zoom: number) => {
      await setMapView(page, BASE.lat, BASE.lon, zoom);
      await page.waitForTimeout(300);
      return size();
    };
    const z8 = await sizeAt(8);
    const z10 = await sizeAt(10);
    const z12 = await sizeAt(12);
    const z14 = await sizeAt(14);
    const z16 = await sizeAt(16);
    // Intermediate zooms are modest (the old dart was 31 px at z8, 36 at z10), not huge.
    expect(z8).toBeGreaterThanOrEqual(34);
    expect(z8).toBeLessThanOrEqual(40);
    expect(z10).toBeGreaterThan(z8);
    expect(z10).toBeLessThanOrEqual(50);
    expect(z12).toBeGreaterThan(z10);
    expect(z12).toBeLessThanOrEqual(56);
    // From the whole-airport view (z14) in, they shrink: at z16 neighbouring
    // narrow-body stands are ~29 px apart at Heathrow's latitude, 36 px here.
    expect(z14).toBeLessThan(z12);
    expect(z16).toBeLessThan(z14);
    expect(z16).toBeLessThanOrEqual(28);
    expect(z16).toBeGreaterThanOrEqual(20); // still easy to hit
  });

  test("at stand zoom, planes 55 m apart (neighbouring gates) are both drawn", async ({ page }) => {
    // 0.0005 deg of latitude is ~55 m.
    await serve(page, [plane("aaaaaa", "GATE1", BASE), plane("bbbbbb", "GATE2", { lat: BASE.lat + 0.0005, lon: BASE.lon })], 16);
    await expect.poll(() => count(page), { timeout: 10_000 }).toBe(2);
  });

  test("at Heathrow's latitude, planes at neighbouring narrow-body stands (43 m) are both drawn and don't overlap", async ({ page }) => {
    const LHR = { lat: 51.47, lon: -0.454 };
    const list = [plane("aaaaaa", "STAND1", LHR), plane("bbbbbb", "STAND2", { lat: LHR.lat + 43 / 111_195, lon: LHR.lon })];
    await serve(page, list, 16);
    await setMapView(page, LHR.lat, LHR.lon, 16);
    await expect.poll(() => count(page), { timeout: 10_000 }).toBe(2);
    const [a, b] = await renderedPlanes(page);
    expect(Math.hypot(a.x - b.x, a.y - b.y)).toBeGreaterThanOrEqual(Math.max(a.size, b.size));
  });

  test("on a phone they are about 20% bigger, for a finger", async ({ page }) => {
    await page.setViewportSize({ width: 400, height: 800 });
    await serve(page, [plane("aaaaaa", "SOLO", BASE)], 10);
    await expect.poll(() => count(page), { timeout: 10_000 }).toBe(1);
    const z10 = (await renderedPlanes(page))[0].size;
    expect(z10).toBeGreaterThanOrEqual(50); // 43 on a laptop
    expect(z10).toBeLessThanOrEqual(56);
    await setMapView(page, BASE.lat, BASE.lon, 16);
    await page.waitForTimeout(300);
    expect((await renderedPlanes(page))[0].size).toBeLessThanOrEqual(32);
  });

  test("on a phone, neighbouring gates at stand zoom are both drawn", async ({ page }) => {
    await page.setViewportSize({ width: 400, height: 800 });
    await serve(page, [plane("aaaaaa", "GATE1", BASE), plane("bbbbbb", "GATE2", { lat: BASE.lat + 0.0006, lon: BASE.lon })], 16); // ~67 m
    await expect.poll(() => count(page), { timeout: 10_000 }).toBe(2);
  });
});

test.describe("panning at a fixed zoom", () => {
  // Petter's screencast: panning over Stockholm made planes all over the screen pop in and out.
  // Rows of planes ~0.6 icons apart, so every plane overlaps its neighbours and only every other
  // one fits. Re-picking from scratch on each pan let a plane leaving at the edge flip a whole row.
  const rows = Array.from({ length: 3 }, (_, r) =>
    Array.from({ length: 180 }, (_, i) => plane(`r${r}${i.toString(16).padStart(4, "0")}`, `R${r}N${i}`, { lat: BASE.lat - 0.15 + r * 0.15, lon: 13.5 + i * 0.05 })),
  ).flat();

  /**
   * The icao24s drawn once the view's own /live response has landed and been
   * applied. The clock is frozen (serve, `frozen`), so the app's viewport
   * debounce is what an un-stepped view is waiting out: stepping past it is
   * what puts the view's request on the wire, and waiting for that response is
   * the state to wait on, not a duration. Reading the plane layer's source
   * works while the frozen frames render nothing.
   */
  async function drawnAfterView(page: Page, live: ReturnType<typeof trackRequests>): Promise<Set<string>> {
    const sentBefore = live.sent.length;
    await page.clock.fastForward(300); // past the viewport debounce (VIEWPORT_DEBOUNCE_MS)
    await expect
      .poll(() => live.landed.length, { timeout: 15_000, message: "the view's /live response landed" })
      .toBeGreaterThan(sentBefore);
    return new Set(await planeLayerIds(page));
  }

  test("a plane on screen in two consecutive views is drawn in both", async ({ page }) => {
    // Nine views of a few hundred planes, each waited out: map + software WebGL on a
    // shared 0.4-CPU sandbox is tight when the box is loaded. The waits are state (a
    // frozen clock and the view's own request), so this only widens the budget.
    test.setTimeout(120_000);
    // The request tracker is registered before the app boots so it also sees the
    // opening view's /live request, which the frozen clock holds until the first step.
    const live = trackRequests(page, /\/api\/flights\/live\?/);
    await serve(page, rows, 9, true);
    const box = (await page.locator(".map-container").boundingBox())!;
    const onScreen = (lat: number, lon: number) => withMap(page, (map, lat: number, lon: number) => map.project(lat, lon), lat, lon);
    const byId = new Map(rows.map((p) => [p.icao24, p]));

    let lon = BASE.lon;
    let before = await drawnAfterView(page, live);
    expect(before.size).toBeGreaterThan(30);
    for (let step = 0; step < 8; step++) {
      lon += 0.13; // ~47 px at z9: a short drag
      await setMapView(page, BASE.lat, lon, 9);
      const after = await drawnAfterView(page, live);
      const lost: string[] = [];
      for (const id of before) {
        if (after.has(id)) continue;
        const p = byId.get(id)!;
        const pt = await onScreen(p.latitude, p.longitude);
        // Still well inside the view after the pan, so it should still be drawn.
        if (insetContains(box, pt, 40)) lost.push(p.callsign);
      }
      expect(lost, `step ${step}: planes still on screen that stopped being drawn`).toEqual([]);
      before = after;
    }
  });
});

test.describe("pickNonOverlapping remembers what it drew", () => {
  const at = (icao24: string, x: number): Candidate => ({ icao24, x, y: 100, active: true });
  const box = 40; // overlap spacing 28 px; a newcomer displaces a drawn plane within 14 px

  test("a plane drawn last time keeps its place next to a higher-priority newcomer, but not under one", () => {
    pickNonOverlapping([at("hyA", 0), at("hyB", 500)], [], box); // discovery order: hyA, then hyB
    const memory = newDeclutterMemory();
    expect([...pickNonOverlapping([at("hyB", 100)], [], box, Infinity, memory)]).toEqual(["hyB"]);
    // From scratch hyA wins, being discovered first.
    expect([...pickNonOverlapping([at("hyA", 120), at("hyB", 100)], [], box)]).toEqual(["hyA"]);
    // But hyB was just drawn and hyA only overlaps the edge of its box: hyB stays.
    expect([...pickNonOverlapping([at("hyA", 120), at("hyB", 100)], [], box, Infinity, memory)]).toEqual(["hyB"]);
    // Right on top of it, the higher-priority plane takes its place.
    expect([...pickNonOverlapping([at("hyA", 105), at("hyB", 100)], [], box, Infinity, memory)]).toEqual(["hyA"]);
  });
});
