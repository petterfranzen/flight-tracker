import { expect, test, type Page, type WebSocketRoute } from "@playwright/test";
import { flightStatusOf, clockAtFixtures, findMarkerNear, LIVE_FIXTURE, mockFlightApi, setMapView, waitForMapReady, waitForPlanes } from "./helpers";

// The aircraft dossier's Speed and Vertical rate rows (dossierPanel.ts).
// Selecting from a marker only gives a LiveMarker, which carries neither,
// so both rows read "—" until a full FlightPosition arrives — here via the
// WebSocket push feed, with the priority poll held at 404 so it can't race.

test.describe("dossier speed and vertical rate", () => {
  test("show '—' until a full position arrives, then km/h and signed m/s", async ({ page }) => {
    // A live push is a fresh report; a months-old one reads "at last report"
    // (below). The pushes are stamped 1s apart from here, and a viewport
    // snapshot is stamped at `base` itself: always older than every push.
    const base = Date.now() - 60_000;
    await mockFlightApi(page);
    await page.route("**/api/flights/*/live*", (route) => route.fulfill({ status: 404, json: null }));
    // /live answers with a LiveMarker — identity, position and heading only
    // (FlightController.live), never the altitude, speed or vertical rate the
    // dossier reads. Serving the shared fixture's full rows here let a
    // background viewport refresh land mid-test and overwrite the very fields
    // a push had just filled in with the fixture's months-old capture, and
    // stamp the dossier stale: the row flipped back to "… (at last report)".
    // Serve the server's own shape so a snapshot can only ever be superseded
    // by a push, and the pushes stay the only writer of those fields.
    await page.route(/\/api\/flights\/live(\?|$)/, (route) =>
      route.fulfill({
        json: LIVE_FIXTURE.map(({ icao24, callsign, latitude, longitude, headingDeg, onGround }) => ({
          icao24,
          callsign,
          observedAt: new Date(base).toISOString(),
          latitude,
          longitude,
          headingDeg,
          onGround,
        })),
      }),
    );
    let feed: WebSocketRoute | null = null;
    await page.routeWebSocket("**/ws/live", (ws) => {
      feed = ws;
    });

    await page.goto("/");
    await waitForMapReady(page);

    const target = LIVE_FIXTURE.find((p) => p.icao24 === "4aad15")!;
    await setMapView(page, target.latitude, target.longitude, 11);
    await waitForPlanes(page);
    await page.waitForTimeout(500);
    await (await findMarkerNear(page, target.latitude, target.longitude)).click();
    await page.getByText(`ICAO24 ${target.icao24.toUpperCase()}`).waitFor({ timeout: 2_000 });

    const speed = page.locator(".details-panel dt", { hasText: /^Speed$/ }).locator("+ dd");
    const verticalRate = page.locator(".details-panel dt", { hasText: /^Vertical rate$/ }).locator("+ dd");
    await expect(speed).toHaveText("—");
    await expect(verticalRate).toHaveText("—");

    expect(feed).not.toBeNull();
    const push = (i: number, velocityMs: number, verticalRateMs: number) =>
      feed!.send(JSON.stringify({ ...target, observedAt: new Date(base + i * 1_000).toISOString(), velocityMs, verticalRateMs }));

    push(1, 231.4, 5.2); // 833.04 km/h
    await expect(speed).toHaveText("833 km/h");
    await expect(verticalRate).toHaveText("+5.2 m/s");

    push(2, 231.4, -3);
    await expect(verticalRate).toHaveText("-3.0 m/s");

    // -0.04 rounds to -0 — must read as level flight, not "-0.0".
    push(3, 231.4, -0.04);
    await expect(verticalRate).toHaveText("+0.0 m/s");
  });

  // A push carries no altitude or speed (LiveFeedBroadcaster). One that beat the
  // poll's response used to leave the plane without either until the next poll.
  test("a push that arrives before the poll's response doesn't cost the panel its altitude and speed", async ({ page }) => {
    const target = LIVE_FIXTURE.find((p) => p.icao24 === "4aad15")!;
    const at = (offsetMs: number) => new Date(Date.now() + offsetMs).toISOString();
    await mockFlightApi(page);
    let answer = () => {};
    const pushed = new Promise<void>((resolve) => (answer = resolve));
    await page.route("**/api/flights/4aad15/live*", async (route) => {
      await pushed;
      await route.fulfill({ json: { ...target, observedAt: at(-60_000), altitudeM: 914, velocityMs: 100, verticalRateMs: -4 } });
    });
    // The list never falls behind the feed: a refresh that lands after the push
    // carries the pushed report, not the fixture's months-old one.
    const { icao24, callsign, latitude, longitude, headingDeg, onGround } = target;
    const marker = { icao24, callsign, observedAt: target.observedAt, latitude, longitude, headingDeg, onGround };
    await page.route(/\/api\/flights\/live(\?|$)/, (route) => route.fulfill({ json: [marker] }));
    let feed: WebSocketRoute | null = null;
    await page.routeWebSocket("**/ws/live", (ws) => {
      feed = ws;
    });
    await page.goto("/");
    await waitForMapReady(page);
    await setMapView(page, target.latitude, target.longitude, 11);
    await waitForPlanes(page);
    await (await findMarkerNear(page, target.latitude, target.longitude)).click();
    const value = (name: string) => page.locator(".details-panel dt", { hasText: new RegExp(`^${name}$`) }).locator("+ dd");
    const updated = page.locator(".details-panel-updated");
    await expect(updated).toContainText("⚠");

    marker.observedAt = at(-1_000);
    feed!.send(JSON.stringify(marker));
    await expect(updated).not.toContainText("⚠"); // the push is in
    answer();
    await expect(value("Altitude")).toHaveText("914 m");
    await expect(value("Speed")).toHaveText("360 km/h");
    await expect(value("Vertical rate")).toHaveText("-4.0 m/s");
  });

  // SAS532: "Climbing" beside +0.0 m/s. The dossier, and the phase in it, is read
  // once; altitude and vertical rate are polled for as long as the panel is open.
  test("the phase follows the vertical rate, not the dossier read when the plane was opened", async ({ page }) => {
    const target = LIVE_FIXTURE.find((p) => p.icao24 === "4aad15")!;
    let report: { altitudeM: number | null; verticalRateMs: number | null; flightPhase: string | null } =
      { altitudeM: 10_843, verticalRateMs: 6.5, flightPhase: "CLIMBING" };
    await page.clock.install();
    await mockFlightApi(page);
    await page.route("**/api/aircraft/4aad15", (route) => route.fulfill({ json: { icao24: "4aad15", flightPhase: "CLIMBING" } }));
    // The list and the panel's own poll agree, as on the server: both carry a report from just now.
    let skippedMs = 0;
    const observedAt = () => new Date(Date.now() + skippedMs).toISOString();
    await page.route("**/api/flights/4aad15/live*", (route) => route.fulfill({ json: { ...target, observedAt: observedAt(), ...report } }));
    const { icao24, callsign, latitude, longitude, headingDeg, onGround } = target;
    await page.route(/\/api\/flights\/live(\?|$)/, (route) =>
      route.fulfill({ json: [{ icao24, callsign, observedAt: observedAt(), latitude, longitude, headingDeg, onGround }] }),
    );
    await page.goto("/");
    await waitForMapReady(page);
    await setMapView(page, target.latitude, target.longitude, 11);
    await waitForPlanes(page);
    await (await findMarkerNear(page, target.latitude, target.longitude)).click();
    const value = (name: string) => page.locator(".details-panel dt", { hasText: new RegExp(`^${name}$`) }).locator("+ dd");
    await expect(value("Vertical rate")).toHaveText("+6.5 m/s");
    await expect(value("Phase")).toHaveText("Climbing");

    report = { altitudeM: 11_438, verticalRateMs: 0, flightPhase: "CRUISING" };
    skippedMs = 75_000; // past the next poll
    await page.clock.fastForward(75_000);
    await expect(value("Vertical rate")).toHaveText("+0.0 m/s");
    await expect(value("Phase")).toHaveText("Cruising");

    // Neither altitude nor rate: no phase, and not the dossier's old one.
    report = { altitudeM: null, verticalRateMs: null, flightPhase: null };
    skippedMs = 150_000;
    await page.clock.fastForward(75_000);
    await expect(value("Vertical rate")).toHaveText("—");
    await expect(value("Phase")).toHaveText("—");
  });
});

// AFR88HJ at ARN: "Landed 90% (inferred)", last updated 1 h ago, yet the panel
// still read 230 km/h, -2.9 m/s and ETA 1m from its last airborne report.
test.describe("dossier values once the flight is over or the data is stale", () => {
  // The page's clock runs 20 min after the fixture's reports: every one is stale.
  const target = LIVE_FIXTURE.find((p) => p.icao24 === "4d00d9")!; // airborne, 128.84 m/s, +6.5 m/s

  async function open(page: Page, state: string | null, dossier: Record<string, unknown> = {}) {
    await clockAtFixtures(page);
    await mockFlightApi(page);
    await page.route("**/api/aircraft/4d00d9", (route) => route.fulfill({ json: { icao24: "4d00d9", etaMinutes: 1, flightMinutes: 40, ...dossier } }));
    if (state) {
      await page.route("**/api/flights/4d00d9/status", (route) =>
        route.fulfill({
          json: { icao24: "4d00d9", state, confidence: 0.9, source: "physics", sourceKind: "inferred", lastSeenAt: target.observedAt, lastSeenLat: target.latitude, lastSeenLon: target.longitude, estimate: null, landing: null, gate: null, terminal: null, confirmedAt: null, flightStatus: flightStatusOf(state, target.observedAt) },
        }),
      );
    }
    await page.goto("/");
    await waitForMapReady(page);
    await setMapView(page, target.latitude, target.longitude, 11);
    await waitForPlanes(page);
    await (await findMarkerNear(page, target.latitude, target.longitude)).click();
    await page.getByText("ICAO24 4D00D9").waitFor({ timeout: 5_000 });
  }
  const value = (page: Page, name: string) => page.locator(".details-panel dt", { hasText: new RegExp(`^${name}$`) }).locator("+ dd");

  test("a landed flight shows no speed, climb or ETA", async ({ page }) => {
    await open(page, "LANDED_INFERRED");
    await expect(page.locator(".details-panel-status")).toHaveText(/Landed 90% \(inferred\)/);
    await expect(value(page, "Speed")).toHaveText("—");
    await expect(value(page, "Vertical rate")).toHaveText("—");
    await expect(value(page, "ETA")).toHaveText("—");
  });

  test("a stale airborne report is shown as what it was at the last report", async ({ page }) => {
    await open(page, null);
    await expect(value(page, "Speed")).toHaveText("464 km/h (at last report)");
    await expect(value(page, "Vertical rate")).toHaveText("+6.5 m/s (at last report)");
    await expect(value(page, "ETA")).toHaveText("1m (at last report)");
  });

  test("a below-zero cruising altitude is not shown", async ({ page }) => {
    // DFL5800: -23 m, a barometric reading on a high-pressure day.
    await open(page, null, { cruisingAltitudeM: -23 });
    await expect(value(page, "Cruising altitude")).toHaveText("—");
    await expect(value(page, "Altitude")).toHaveText("4755 m");
  });
});

test.describe("dossier field layout", () => {
  // Origin and Destination ("wide" fields) stack value under label,
  // full-width and left-aligned, so long airport names fit in at most
  // two lines.  Short fields (Type, Phase, Altitude) keep the side-by-
  // side label-left / value-right layout.  Assertions use geometry, not
  // pixel snapshots, as the task asks.

  const target = LIVE_FIXTURE.find((p) => p.icao24 === "4aad15")!;

  async function openDossier(page: Page, dossier: Record<string, unknown>) {
    await clockAtFixtures(page);
    await mockFlightApi(page);
    await page.route("**/api/aircraft/4aad15", (route) =>
      route.fulfill({ json: { icao24: "4aad15", ...dossier } }),
    );
    await page.goto("/");
    await waitForMapReady(page);
    await setMapView(page, target.latitude, target.longitude, 11);
    await waitForPlanes(page);
    await (await findMarkerNear(page, target.latitude, target.longitude)).click();
    await page.getByText("ICAO24 4AAD15").waitFor({ timeout: 5_000 });
  }

  // Read an element's bounding rect by its tag name and text content.
  // Uses in-page evaluate to avoid Playwright boundingBox() returning
  // null for flex/grid children.
  async function rect(page: Page, tag: string, text: string) {
    return page.evaluate(({ t, txt }) => {
      const el = [...document.querySelectorAll(t)].find(
        e => e.textContent?.trim() === txt,
      );
      if (!el) throw new Error(t + ' "' + txt + '" not found');
      const r = el.getBoundingClientRect();
      return { x: r.x, y: r.y, w: r.width, h: r.height };
    }, { t: tag, txt: text });
  }

  test("desktop: wide fields stack value under label, full width", async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await openDossier(page, {
      model: "Airbus A320",
      originAirportName: "Banjul International Airport",
      originAirport: "GBYD",
      originAirportIata: "BJL",
      destinationAirportName: "Lungi International Airport",
      destinationAirport: "GFLL",
      destinationAirportIata: "FNA",
      flightPhase: "LEVEL",
    });

    // Confirm elements are visible.
    const originDd = page.locator(".details-panel dt", { hasText: /^Origin$/ }).locator("+ dd");
    await expect(originDd).toBeVisible();
    await expect(originDd).toContainText("Banjul");

    const oDt = await rect(page, "dt", "Origin");
    const oDd = await rect(page, "dd", "Banjul International Airport (GBYD / BJL)");

    // Wide field: dd is below its dt (stacked, not side-by-side).
    expect(oDd.y).toBeGreaterThanOrEqual(oDt.y + oDt.h - 1);

    // Wide field: dd left edge aligns with dt left edge (same column).
    expect(Math.abs(oDd.x - oDt.x)).toBeLessThanOrEqual(2);
    // ...and its text starts at the left, not pushed to the right edge.
    const originAlign = await page.evaluate(() => {
      const dt = [...document.querySelectorAll(".details-panel dt")].find((e) => e.textContent?.trim() === "Origin");
      return getComputedStyle(dt!.nextElementSibling!).textAlign;
    });
    expect(originAlign).toBe("left");

    // Wide field: dd takes full panel content width (~256px at 300px panel).
    expect(oDd.w).toBeGreaterThanOrEqual(200);

    const dDt = await rect(page, "dt", "Destination");
    const dDd = await rect(page, "dd", "Lungi International Airport (GFLL / FNA)");
    expect(dDd.y).toBeGreaterThanOrEqual(dDt.y + dDt.h - 1);
    expect(Math.abs(dDd.x - dDt.x)).toBeLessThanOrEqual(2);
    expect(dDd.w).toBeGreaterThanOrEqual(200);
  });

  test("desktop: short fields stay side-by-side, value right-aligned", async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    // Open with both wide and short fields so we can compare right edges.
    await openDossier(page, {
      model: "Boeing 737-800",
      originAirportName: "Banjul International Airport",
      originAirport: "GBYD",
      originAirportIata: "BJL",
      flightPhase: "CLIMBING",
    });

    // Type is a short field (no --wide class on its wrapper).
    const typeWrapper = page.locator(".details-panel-field", { has: page.locator("dt", { hasText: /^Type$/ }) });
    await expect(typeWrapper).not.toHaveClass(/details-panel-field--wide/);

    const tDt = await rect(page, "dt", "Type");
    const tDd = await rect(page, "dd", "Boeing 737-800");

    // Side-by-side: dd starts to the right of dt.
    expect(tDd.x).toBeGreaterThanOrEqual(tDt.x + tDt.w - 2);

    // Right-aligned: the short field's dd right edge matches the wide
    // field's dd right edge (both end at the same 1fr column edge).
    const oDd = await rect(page, "dd", "Banjul International Airport (GBYD / BJL)");
    const oRight = oDd.x + oDd.w;
    const tRight = tDd.x + tDd.w;
    expect(Math.abs(tRight - oRight)).toBeLessThanOrEqual(3);

    // Phase also short: side-by-side.
    const pDt = await rect(page, "dt", "Phase");
    const pDd = await rect(page, "dd", "Climbing");
    expect(pDd.x).toBeGreaterThanOrEqual(pDt.x + pDt.w - 2);
  });

  test("phone sheet unchanged at 390x844", async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await mockFlightApi(page);
    await page.route("**/api/aircraft/4aad15", (route) =>
      route.fulfill({ json: {
        icao24: "4aad15",
        model: "Airbus A320",
        originAirportName: "Banjul International Airport",
        originAirport: "GBYD",
        destinationAirportName: "Lungi International Airport",
        destinationAirport: "GFLL",
      }}),
    );
    await page.goto("/");
    await waitForMapReady(page);
    await setMapView(page, target.latitude, target.longitude, 11);
    await waitForPlanes(page);
    await (await findMarkerNear(page, target.latitude, target.longitude)).click();

    // On the phone the sheet is collapsed; the ICAO24 line is hidden.
    // Wait for the callsign heading instead.
    await page.locator(".details-panel h2").waitFor({ timeout: 5_000 });

    // Tap to expand.
    const toggle = page.locator(".details-panel-expand-toggle");
    await expect(toggle).toBeVisible();
    await toggle.click();

    // The fields grid should now be visible.
    const originDd = page.locator(".details-panel dt", { hasText: /^Origin$/ }).locator("+ dd");
    const destDd = page.locator(".details-panel dt", { hasText: /^Destination$/ }).locator("+ dd");
    await expect(originDd).toBeVisible();
    await expect(destDd).toBeVisible();
    await expect(originDd).toContainText("Banjul");
    await expect(destDd).toContainText("Lungi");

    // The phone layout uses a 2-column grid; wide fields span both.
    const originField = page.locator(".details-panel-field", { has: page.locator("dt", { hasText: /^Origin$/ }) });
    await expect(originField).toHaveClass(/details-panel-field--wide/);
  });
});