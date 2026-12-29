import { expect, test } from "@playwright/test";
import { AIRPORTS } from "./world";
import { mockSignIn, waitForMapReady } from "../helpers";
import {
  POSITION_TOLERANCE_DEG,
  centre,
  clickAirport,
  clickPlane,
  drag,
  expectCentredOn,
  jumpTo,
  pickVisiblePlane,
  planeMarkers,
  routeDrawn,
  routeExtentPx,
  startHarness,
  waitForPlanes,
  wheelZoom,
  zoomLevel,
} from "./harness";

// Regular use of the app, end to end, against a simulated world whose
// aircraft move in real time (see world.ts / harness.ts). Every step is
// screenshotted (attached to the report, video and trace recorded too) and
// health-checked: basemap really drawn, every plane marker on screen at its
// aircraft's true position, no page errors. Runs as its own serial CI step:
// the position checks are timing-sensitive.

test.describe.configure({ mode: "serial" });
test.use({ viewport: { width: 1440, height: 900 }, video: "on", trace: "on" });

const ARN = AIRPORTS.find((a) => a.iata === "ARN")!;
const AMS = AIRPORTS.find((a) => a.iata === "AMS")!;

// Wait for what the steps need, not for a transient element to be visible:
// the screen can be gone before a selector is ever evaluated, and
// `.boot-screen--hidden` lands at the start of a 450 ms fade while the map
// underneath is still re-measuring. main.ts sets data-ready only once the
// opening view has been applied — measuring the container before that is what
// gave the #106 run its null bounding box. The boot screen is waited out
// (removed, or never shown) so step 1's screenshot is not of the overlay.
async function boot(page: import("@playwright/test").Page) {
  await page.goto("/");
  // Waited out, not swallowed: a boot screen that never goes away must fail
  // the step loudly rather than let the position check run against a map
  // that never drew.
  await page.locator(".boot-screen").waitFor({ state: "hidden", timeout: 45_000 });
  await waitForMapReady(page, 45_000);
  await waitForPlanes(page);
}

test.describe("user journeys @scenario", () => {
  test("first visit: boot, pan around, zoom in and out", async ({ page }, testInfo) => {
    test.setTimeout(120_000);
    const h = await startHarness(page, testInfo);
    await h.step("boot screen gone, planes on the cyberpunk map", () => boot(page));
    await expect(page.locator("html")).toHaveAttribute("data-theme", "cyberpunk");

    await h.step("pan east", () => drag(page, -300, 0));
    await h.step("pan back west and north", () => drag(page, 300, 150));
    await h.step("zoom to Arlanda with the scroll wheel", async () => {
      await jumpTo(page, ARN.lat, ARN.lon, 6);
      await wheelZoom(page, 3);
    });
    expect(await zoomLevel(page)).toBeGreaterThanOrEqual(8);
    await h.step("zoom in further", () => wheelZoom(page, 2));
    expect((await planeMarkers(page)).length, "individual planes at z10 near ARN").toBeGreaterThan(0);
    await h.step("pan around zoomed in", () => drag(page, -250, 120));
    await h.step("zoom back out to the overview", () => wheelZoom(page, -4));
    await waitForPlanes(page);
    await expect(page.locator(".cluster-icon")).toHaveCount(0);
    await h.step("zoom in again: drawn from cache, still correct", () => wheelZoom(page, 4));
    expect(h.restarts, "restart only on page load (status says the window is open, so never)").toBe(0);
  });

  test("select a plane, favourite it, zoom out to see its whole trajectory", async ({ page }, testInfo) => {
    test.setTimeout(120_000);
    const h = await startHarness(page, testInfo);
    await mockSignIn(page); // favourites need a profile
    await h.step("boot", () => boot(page));
    await h.step("zoom in at Arlanda", () => jumpTo(page, ARN.lat, ARN.lon, 10));
    const callsign = await pickVisiblePlane(page, ARN);
    await h.step(`select ${callsign}`, () => clickPlane(page, callsign));
    await expectCentredOn(page, h, callsign, "after selecting");
    const a = h.world.byCallsign(callsign)!;
    const dossier = h.world.dossier(a);
    await expect(page.locator(".details-panel")).toContainText(dossier.originAirportIata);
    await expect(page.locator(".details-panel")).toContainText(dossier.destinationAirportIata);

    await h.step("favourite the aircraft", () => page.locator(".details-panel-favorite-toggle").first().click());
    await expect(page.locator(".details-panel-favorite-toggle").first()).toHaveClass(/--active/);

    await h.step("zoom out to see the whole trajectory", () => wheelZoom(page, -3));
    await expect.poll(() => routeDrawn(page), { message: "trajectory drawn" }).toBe(true);
    // The trail covers the whole leg: 40 minutes ≈ 5° of flight, so at z7 it
    // must span far more than a point, and end at the aircraft.
    const bbox = await routeExtentPx(page);
    expect(Math.max(bbox.width, bbox.height), "trajectory drawn as a long line").toBeGreaterThan(150);
    const selected = (await planeMarkers(page)).find((m) => m.callsign === callsign);
    expect(selected, "selected aircraft still drawn when zoomed out").toBeTruthy();
  });

  test("favourites always take you to the aircraft's true current position", async ({ page }, testInfo) => {
    test.setTimeout(150_000);
    const h = await startHarness(page, testInfo);
    await mockSignIn(page); // favourites need a profile
    await h.step("boot", () => boot(page));
    await h.step("zoom in at Arlanda", () => jumpTo(page, ARN.lat, ARN.lon, 10));
    const first = await pickVisiblePlane(page, ARN);
    await h.step(`select and favourite ${first}`, async () => {
      await clickPlane(page, first);
      await page.locator(".details-panel-favorite-toggle").first().click();
    });
    await h.step("open favourites (starts its live-status polling)", async () => {
      await page.locator(".details-panel-close").click();
      await page.locator(".favorites-panel-toggle:visible, .favorites-panel-fab:visible").first().click();
    });
    await expect(page.locator(".favorites-panel-item-status").first()).toHaveText("live now");

    await h.step("go elsewhere (Amsterdam) and let time pass", async () => {
      await jumpTo(page, AMS.lat, AMS.lon, 9);
      await page.waitForTimeout(12_000); // favourites last polled up to 20s ago
    });
    await h.step(`click ${first} in favourites`, () => page.locator(".favorites-panel-item-select", { hasText: first }).click());
    await expectCentredOn(page, h, first, "after clicking the favourite");
    // Polled: a single sample can land just before the next push is drawn.
    await expect
      .poll(
        async () => {
          const drawn = (await planeMarkers(page)).find((m) => m.callsign === first);
          const truth = h.world.positionAt(h.world.byCallsign(first)!);
          return drawn ? Math.hypot(drawn.lat - truth.lat, drawn.lon - truth.lon) : Infinity;
        },
        { message: "favourite drawn at its true position" },
      )
      .toBeLessThan(POSITION_TOLERANCE_DEG);
  });

  test("search by flight number and by airport (KLR / Kalmar / ESMQ)", async ({ page }, testInfo) => {
    test.setTimeout(150_000);
    const h = await startHarness(page, testInfo);
    await h.step("boot", () => boot(page));

    await h.step("search a flight number", async () => {
      await page.getByPlaceholder("Flight number").fill("BRX10");
      await page.getByPlaceholder("Flight number").press("Enter");
    });
    // The simulated world has no schedule boards: the hits are the live callsign matches.
    const hits = page.locator(".flight-search-hit--live");
    await expect(hits.first()).toBeVisible();
    const pickedByNumber = (await hits.first().locator(".flight-search-name").textContent())!.trim();
    await page.waitForTimeout(6_000); // the result's position ages while the user reads the list
    await h.step(`go to ${pickedByNumber} from the results`, () => hits.first().getByRole("button", { name: "Go to" }).click());
    await expectCentredOn(page, h, pickedByNumber, "after picking a flight-number result");
    await page.locator(".details-panel-close").click();

    for (const query of ["KLR", "Kalmar", "ESMQ"]) {
      await h.step(`airport search: ${query}`, async () => {
        await page.getByPlaceholder("Search by airport…").fill(query);
        await expect(page.locator("#flight-search-route-listbox .flight-search-callsign").first()).toBeVisible();
      });
      const shown = await page.locator("#flight-search-route-listbox .flight-search-callsign").allTextContents();
      const expected = h.world.searchByAirport("ESMQ").map((a) => a.callsign).sort().slice(0, 8);
      expect(shown.map((s) => s.trim()).sort(), `results for ${query}: every flight to/from Kalmar`).toEqual(expected);
    }
    const toKalmar = (await page.locator("#flight-search-route-listbox .flight-search-callsign").first().textContent())!.trim();
    await h.step(`select ${toKalmar} from the airport results`, () => page.locator("#flight-search-route-listbox .flight-search-callsign").first().click());
    await expectCentredOn(page, h, toKalmar, "after picking an airport-search result");
    await expect(page.locator(".details-panel")).toContainText("KLR");
  });

  test("reselecting across the map, airport dossier, live updates", async ({ page }, testInfo) => {
    test.setTimeout(150_000);
    const h = await startHarness(page, testInfo);
    await h.step("boot", () => boot(page));
    await h.step("zoom in at Arlanda", () => jumpTo(page, ARN.lat, ARN.lon, 10));
    const atArn = await pickVisiblePlane(page, ARN);
    await h.step(`select ${atArn}`, () => clickPlane(page, atArn));
    await h.step("zoom out, go to Amsterdam, zoom in", async () => {
      await wheelZoom(page, -4);
      await jumpTo(page, AMS.lat, AMS.lon, 6);
      await wheelZoom(page, 4);
    });
    const atAms = await pickVisiblePlane(page, AMS);
    await h.step(`select ${atAms}`, () => clickPlane(page, atAms));
    await expectCentredOn(page, h, atAms, "after reselecting at AMS (must not fly back to ARN)");
    await page.locator(".details-panel-close").click();

    await h.step("watch live updates for 10s", () => page.waitForTimeout(10_000));
    await h.step("open the Schiphol airport dossier", async () => {
      await clickAirport(page, "AMS");
      await expect(page.locator("#airport-details-panel-heading")).toBeVisible();
    });
    await expect(page.locator(".details-panel")).toContainText("AMS / EHAM");
    await expect(page.locator(".details-panel")).toContainText("Amsterdam");
    const arrivals = page.getByRole("region", { name: /^Arrivals/ }).getByRole("button");
    await expect(arrivals.first()).toContainText("→ AMS");
    const arriving = (await arrivals.first().locator(".details-panel-flight-callsign").textContent())!;
    await h.step(`open ${arriving} from the arrivals`, () => arrivals.first().click());
    await expectCentredOn(page, h, arriving, "after picking an arrival on the airport's sheet");
    await page.locator(".details-panel-close").click();
  });
});
