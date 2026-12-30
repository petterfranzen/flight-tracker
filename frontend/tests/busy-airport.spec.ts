import { expect, test, type Page } from "@playwright/test";
import { clickLocate, LIVE_FIXTURE, mockFlightApi, renderedAirports, renderedPlanes, setMapView, waitForMapReady, withMap } from "./helpers";

// Opening an airport with planes parked on it: its code on the map wins over a
// plane there (ui/defaultAirports.ts), and "Search by airport" lists the
// airport itself first.

const ARN = { lat: 59.65112, lon: 17.93073 }; // worldMapData.ts
const ZOOM = 9;
const PX_PER_DEGREE = (256 * 2 ** ZOOM) / 360;
/** The middle of the code chip, px right of the dot. */
const LABEL_DX = 23;
const ARLANDA = { icaoCode: "ESSA", iataCode: "ARN", name: "Stockholm-Arlanda Airport", municipality: "Stockholm", country: "SE", latitude: ARN.lat, longitude: ARN.lon };
const LANDVETTER = { icaoCode: "ESGG", iataCode: "GOT", name: "Göteborg-Landvetter Airport", municipality: "Göteborg", country: "SE", latitude: 57.662799, longitude: 12.279800 };
const MADRID = { latitude: 40.4168, longitude: -3.7038 };
const PLANE = LIVE_FIXTURE.find((p) => p.icao24 === "4aad15")!;

/** The fixture plane parked `dx` px right of and `dy` px below Arlanda's dot. */
const parked = (dx: number, dy: number) => ({
  ...PLANE,
  observedAt: new Date().toISOString(),
  latitude: ARN.lat - (dy / PX_PER_DEGREE) * Math.cos((ARN.lat * Math.PI) / 180),
  longitude: ARN.lon + dx / PX_PER_DEGREE,
  velocityMs: 0,
  onGround: true,
});

async function openMap(page: Page, plane: ReturnType<typeof parked>) {
  await mockFlightApi(page);
  await page.route(/\/api\/flights\/live(\?|$)/, (route) => route.fulfill({ json: [plane] }));
  await page.route(`**/api/flights/${plane.icao24}/live*`, (route) => route.fulfill({ json: plane }));
  await page.goto("/");
  await waitForMapReady(page);
  await setMapView(page, ARN.lat, ARN.lon, ZOOM);
  await expect.poll(async () => (await renderedPlanes(page)).map((p) => p.icao24)).toEqual([plane.icao24]);
  await expect.poll(async () => (await renderedAirports(page)).some((a) => a.code === "ARN")).toBe(true);
  await page.locator(".boot-screen:not(.boot-screen--hidden)").waitFor({ state: "detached" });
}

/** Clicks the map `dx`, `dy` px from Arlanda's dot, once the map answers there:
 *  after a jump the dot has its new place a frame before a click can hit it. */
async function clickNearArlanda(page: Page, dx: number, dy: number) {
  let dot = { x: 0, y: 0 };
  await expect(async () => {
    dot = (await renderedAirports(page)).find((a) => a.code === "ARN")!;
    const hit = await withMap(
      page,
      (map, x: number, y: number) => {
        const box = map.getContainer().getBoundingClientRect();
        return map.hitAt({ x: x - box.x, y: y - box.y }) !== null;
      },
      dot.x,
      dot.y,
    );
    expect(hit).toBe(true);
  }).toPass({ timeout: 5_000 });
  await page.mouse.click(dot.x + dx, dot.y + dy);
}

const mapView = (page: Page) =>
  withMap(page, (map) => ({ lat: map.getCenter().lat, lon: map.getCenter().lon, zoom: map.getZoom(), moving: map.isMoving() }));

const airportSheet = (page: Page) => page.locator(".details-panel", { hasText: "ARN" }).filter({ has: page.locator(".details-panel-eyebrow", { hasText: /airport/i }) });
const planeSheet = (page: Page) => page.getByText(`ICAO24 ${PLANE.icao24.toUpperCase()}`);

async function searchAirports(page: Page, text: string) {
  if (!(await page.locator(".flight-search-airport-input").isVisible())) await page.locator(".flight-search-fab").click();
  await page.locator(".flight-search-airport-input").fill(text);
}

for (const viewport of [{ width: 390, height: 844 }, { width: 1280, height: 800 }]) {
  const phone = viewport.width === 390;

  test.describe(`${viewport.width}x${viewport.height}`, () => {
    test.use({ viewport });

    test("the airport's code opens the airport with a plane parked on it", async ({ page }) => {
      await openMap(page, parked(LABEL_DX, 0));
      await clickNearArlanda(page, LABEL_DX, 0);
      await expect(airportSheet(page)).toBeVisible();
      await expect(planeSheet(page)).toHaveCount(0);
    });

    test("a plane parked beside the code still opens", async ({ page }) => {
      await openMap(page, parked(LABEL_DX, 18));
      await clickNearArlanda(page, LABEL_DX, 18);
      await expect(planeSheet(page)).toBeAttached();
      await expect(airportSheet(page)).toHaveCount(0);
    });

    test("where airports are close, each dot opens its own airport", async ({ page }) => {
      await openMap(page, parked(0, 0));
      await setMapView(page, 40.7, -74, 6); // Newark's code lies over the dots of JFK and LaGuardia
      const codes = ["JFK", "LGA", "EWR"];
      await expect.poll(async () => (await renderedAirports(page)).map((a) => a.code)).toEqual(expect.arrayContaining(codes));
      for (const code of codes) {
        const dot = (await renderedAirports(page)).find((a) => a.code === code)!;
        await page.mouse.click(dot.x, dot.y);
        await expect(page.locator(".details-panel")).toContainText(code);
        await page.locator(".details-panel").getByRole("button", { name: /close/i }).first().click();
        await expect(page.locator(".details-panel")).toHaveCount(0);
      }
    });

    test(phone ? "the code is a 44 px target" : "the code is only as big a target as it looks", async ({ page }) => {
      await openMap(page, parked(-80, 0));
      for (const dy of [-21, 21]) {
        await clickNearArlanda(page, LABEL_DX, dy);
        if (!phone) continue;
        await expect(airportSheet(page)).toBeVisible();
        await page.locator(".details-panel").getByRole("button", { name: /close/i }).first().click();
        await expect(airportSheet(page)).toHaveCount(0);
      }
      if (phone) return;
      await page.waitForTimeout(500); // only to see that nothing opened
      await expect(page.locator(".details-panel")).toHaveCount(0);
    });

    test("searching by airport lists the airport first, and it opens the sheet", async ({ page }) => {
      await openMap(page, parked(0, 0));
      await page.route("**/api/airports/search*", (route) => route.fulfill({ json: [ARLANDA] }));
      await searchAirports(page, "Stockholm");
      const rows = page.locator(".flight-search-option");
      await expect(rows).toHaveCount(2);
      await expect(rows.nth(0)).toContainText("Stockholm-Arlanda Airport");
      await expect(rows.nth(0)).toContainText("ARN");
      await expect(rows.nth(1)).toContainText(PLANE.callsign!);
      if (phone) expect((await rows.nth(0).boundingBox())!.height).toBeGreaterThanOrEqual(44);

      await rows.nth(0).click();
      await expect(airportSheet(page)).toBeVisible();
      await expect(page.locator(".flight-search-airport-input")).toHaveValue("");
    });

    test("choosing an airport in the search moves the map to it, clear of its sheet", async ({ page }) => {
      await openMap(page, parked(0, 0));
      await page.route("**/api/airports/search*", (route) => route.fulfill({ json: [LANDVETTER] }));
      await searchAirports(page, "Gothenburg");
      await page.locator(".flight-search-option").first().click();
      const sheet = page.locator(".details-panel", { hasText: "GOT" });
      await expect(sheet).toBeVisible();

      await expect(async () => {
        const view = await mapView(page);
        expect(view.moving).toBe(false);
        expect(view.zoom).toBeCloseTo(10, 5);
        const box = (await sheet.boundingBox())!;
        const dot = (await renderedAirports(page)).find((a) => a.code === "GOT")!;
        if (phone) expect(dot.y).toBeLessThan(box.y - 20);
        else expect(dot.x < box.x - 20 || dot.x > box.x + box.width + 20).toBe(true);
        expect(Math.abs(view.lat - LANDVETTER.latitude)).toBeLessThan(0.01);
        expect(Math.abs(view.lon - LANDVETTER.longitude)).toBeLessThan(0.01);
      }).toPass();
    });

    for (const [what, name, at] of [
      ["an airport", "Göteborg-Landvetter Airport", LANDVETTER],
      ["a plane", PLANE.callsign!, ARLANDA], // parked there
    ] as const) {
      test(`choosing ${what} in the search ends following my location`, async ({ page, context }) => {
        // The watch is driven by hand, so a position comes exactly when the test wants one.
        await page.addInitScript(() => {
          navigator.geolocation.watchPosition = (ok) => {
            Object.assign(window, { __fix: (latitude: number, longitude: number) => ok({ coords: { latitude, longitude } } as GeolocationPosition) });
            return 1;
          };
          navigator.geolocation.clearWatch = () => Object.assign(window, { __fix: () => {} });
        });
        await context.setGeolocation(MADRID);
        await openMap(page, parked(0, 0));
        await context.grantPermissions(["geolocation"]);
        const button = page.locator(".map-locate-button");
        await clickLocate(page);
        await expect(button).toHaveAccessibleName("Follow my location");
        await clickLocate(page);
        await expect(button).toHaveAccessibleName("Stop following my location");

        await page.route("**/api/airports/search*", (route) => route.fulfill({ json: [LANDVETTER] }));
        await searchAirports(page, "Gothenburg");
        await page.locator(".flight-search-option", { hasText: name }).click();
        await expect(button).toHaveAccessibleName("Follow my location");
        await expect(button).toHaveAttribute("aria-pressed", "false");

        await page.evaluate(() => (window as unknown as { __fix(lat: number, lon: number): void }).__fix(40.5, -3.7));
        await expect(async () => {
          const view = await mapView(page);
          expect(view.moving).toBe(false);
          expect(Math.abs(view.lat - at.latitude)).toBeLessThan(0.1);
          expect(Math.abs(view.lon - at.longitude)).toBeLessThan(0.1);
        }).toPass();
      });
    }

    test("a position found after an airport was chosen does not take the map away from it", async ({ page }) => {
      await page.addInitScript(() => {
        navigator.geolocation.getCurrentPosition = (ok) => {
          Object.assign(window, { __found: () => ok({ coords: { latitude: 40.4, longitude: -3.7 } } as GeolocationPosition) });
        };
      });
      await openMap(page, parked(0, 0));
      await clickLocate(page);
      await page.route("**/api/airports/search*", (route) => route.fulfill({ json: [LANDVETTER] }));
      await searchAirports(page, "Gothenburg");
      await page.locator(".flight-search-option").first().click();
      await expect(page.locator(".details-panel", { hasText: "GOT" })).toBeVisible();
      await page.evaluate(() => (window as unknown as { __found(): void }).__found());
      await expect(page.locator(".map-locate-button")).toHaveAccessibleName("Follow my location");
      await expect(async () => {
        const view = await mapView(page);
        expect(view.moving).toBe(false);
        expect(Math.abs(view.lat - LANDVETTER.latitude)).toBeLessThan(0.01);
      }).toPass();
    });

    test("clicking an airport on the map leaves the map's view alone", async ({ page }) => {
      await openMap(page, parked(-80, 0));
      await setMapView(page, ARN.lat + 0.2, ARN.lon + 0.2, ZOOM);
      await expect.poll(async () => (await renderedAirports(page)).some((a) => a.code === "ARN")).toBe(true);
      const before = await mapView(page);
      await clickNearArlanda(page, 0, 0);
      await expect(airportSheet(page)).toBeVisible();
      await page.waitForTimeout(500); // only to see that the map does not take off
      const after = await mapView(page);
      expect(after.zoom).toBe(before.zoom);
      expect(Math.abs(after.lat - before.lat)).toBeLessThan(0.01);
      expect(Math.abs(after.lon - before.lon)).toBeLessThan(0.01);
    });

    test("one letter asks for nothing, two do", async ({ page }) => {
      await openMap(page, parked(0, 0));
      const asked: string[] = [];
      page.on("request", (r) => {
        const url = new URL(r.url());
        if (/^\/api\/(airports|flights)\/search$/.test(url.pathname)) asked.push(url.searchParams.get("q") ?? url.searchParams.get("airport") ?? "");
      });
      await searchAirports(page, "a");
      await page.waitForTimeout(600); // only to see that nothing is asked
      await expect(page.locator("#flight-search-route-listbox")).toHaveCount(0);
      expect(asked).toEqual([]);
      await searchAirports(page, "ar");
      await expect.poll(() => asked).toEqual(["ar", "ar"]);
    });

    for (const [what, answer] of [
      ["no flights", { json: [] }],
      ["a failed flight search", { status: 500, json: null }],
    ] as const) {
      test(`the airport is listed and opens with Enter after ${what}`, async ({ page }) => {
        await openMap(page, parked(0, 0));
        await page.route("**/api/airports/search*", (route) => route.fulfill({ json: [ARLANDA] }));
        await page.route("**/api/flights/search*", (route) => route.fulfill(answer));
        await searchAirports(page, "ARN");
        await expect(page.locator(".flight-search-option")).toHaveCount(1);
        await expect(page.locator(".flight-search-airport")).toContainText("No matching flights");
        await page.locator(".flight-search-airport-input").press("Enter");
        await expect(airportSheet(page)).toBeVisible();
      });
    }

    test("a failed airport lookup still lists the flights", async ({ page }) => {
      await openMap(page, parked(0, 0));
      await page.route("**/api/airports/search*", (route) => route.fulfill({ status: 500, json: null }));
      await searchAirports(page, "ARN");
      await expect(page.locator(".flight-search-option")).toHaveCount(1);
      await expect(page.locator(".flight-search-option")).toContainText(PLANE.callsign!);
    });
  });
}
