import { expect, test, type Page } from "@playwright/test";
import { LIVE_FIXTURE, mapCentre, mockFlightApi, planeTarget, setMapView, settledBox, waitForMapReady, waitForPlanes } from "./helpers";

/**
 * Links to a flight and to an airport: the address follows what is open,
 * opening it shows the same, and Share hands it on with nothing else in it.
 */

const PHONE = { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true };
const DESKTOP = { viewport: { width: 1280, height: 800 } };
const PLANE = LIVE_FIXTURE.find((p) => p.icao24 === "4aad15")!;
const CALLSIGN = PLANE.callsign!.trim();
const FLIGHT_QUERY = `?flight=${CALLSIGN}&plane=${PLANE.icao24}`;
const ARN = { icaoCode: "ESSA", iataCode: "ARN", name: "Stockholm Arlanda Airport", municipality: "Stockholm", country: "SE", latitude: 59.6519, longitude: 17.9186 };
const BEFORE = "/before-the-app";

const panel = (page: Page) => page.locator(".details-panel");
const title = (page: Page) => page.locator(".details-panel-title");
const notice = (page: Page) => page.locator(".link-notice");
const shareButton = (page: Page) => page.getByRole("button", { name: /^Share a link to / });
const query = (page: Page) => new URL(page.url()).search;

async function mock(page: Page): Promise<void> {
  await mockFlightApi(page);
  await page.route("**/api/airports/info*", (route) =>
    new URL(route.request().url()).searchParams.get("code") === "ARN" ? route.fulfill({ json: ARN }) : route.fulfill({ status: 404, json: null }),
  );
  await page.route(`**${BEFORE}`, (route) => route.fulfill({ contentType: "text/html", body: "<title>before</title>" }));
}

async function open(page: Page, address: string): Promise<void> {
  await page.goto(address);
  await waitForMapReady(page);
}

/** Records what the page hands to the phone's share sheet, or to the clipboard. */
async function recordShares(page: Page): Promise<() => Promise<unknown[]>> {
  await page.addInitScript(() => {
    const shares: unknown[] = [];
    Object.assign(window, { __shares: shares });
    Object.defineProperty(navigator, "share", { configurable: true, value: async (data: unknown) => void shares.push(data) });
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: async (text: string) => void shares.push(text) } });
  });
  return () => page.evaluate(() => (window as unknown as { __shares: unknown[] }).__shares);
}

test.describe("the address follows what is open", () => {
  test.use(DESKTOP);

  test("a plane, then an airport, then nothing; other parameters stay", async ({ page }) => {
    await mock(page);
    await open(page, "/?vpdebug=1");
    await setMapView(page, PLANE.latitude, PLANE.longitude, 11);
    await waitForPlanes(page);
    await expect(() => planeTarget(page, PLANE.icao24).click()).toPass({ timeout: 10_000 });
    await expect.poll(() => query(page)).toBe(`?vpdebug=1&flight=${CALLSIGN}&plane=${PLANE.icao24}`);

    await page.route("**/api/airports/search*", (route) => route.fulfill({ json: [ARN] }));
    const steps = await page.evaluate(() => history.length);
    await page.locator(".flight-search-airport-input").fill("ARN");
    await page.locator(".flight-search-airport-input").press("Enter");
    await page.locator(".flight-search-option", { hasText: ARN.name }).click();
    await expect(title(page)).toHaveText(ARN.name);
    await expect.poll(() => query(page)).toBe("?vpdebug=1&airport=ARN");
    expect(await page.evaluate(() => history.length)).toBe(steps); // one panel, one step

    await page.getByRole("button", { name: "Close airport details" }).first().click();
    await expect(panel(page)).toHaveCount(0);
    await expect.poll(() => query(page)).toBe("?vpdebug=1");
  });

  test("a plane without a callsign is named by its address, and by its flight once that is known", async ({ page }) => {
    await mock(page);
    let callsign: string | null = null;
    await page.route(`**/api/flights/${PLANE.icao24}/live*`, (route) => route.fulfill({ json: { ...PLANE, callsign, observedAt: new Date().toISOString() } }));
    await open(page, `/?plane=${PLANE.icao24}`);
    await expect(title(page)).toHaveText(PLANE.icao24.toUpperCase());
    await expect.poll(() => query(page)).toBe(`?plane=${PLANE.icao24}`);
    callsign = CALLSIGN;
    await expect.poll(() => query(page), { timeout: 20_000 }).toBe(`?plane=${PLANE.icao24}&flight=${CALLSIGN}`);
  });
});

for (const [name, device] of Object.entries({ phone: PHONE, desktop: DESKTOP })) {
  test.describe(`opening a link on a ${name}`, () => {
    test.use(device);

    test("a flight: its panel opens with the map on it, Back closes it, and Back again leaves", async ({ page }) => {
      await mock(page);
      await page.goto(BEFORE);
      await open(page, `/${FLIGHT_QUERY}`);
      await expect(title(page)).toHaveText(CALLSIGN);
      await expect.poll(async () => Math.abs((await mapCentre(page)).lon - PLANE.longitude)).toBeLessThan(0.5);
      expect(query(page)).toBe(FLIGHT_QUERY);

      await page.goBack();
      await expect(panel(page)).toHaveCount(0);
      await expect.poll(() => query(page)).toBe("");
      await page.goBack();
      await expect(page).toHaveURL(new RegExp(`${BEFORE}$`));
    });

    test("an airport: its panel opens with the map on it, again after a reload", async ({ page }) => {
      await mock(page);
      await open(page, "/?airport=arn");
      for (const step of ["opened", "reloaded"]) {
        if (step === "reloaded") {
          await page.reload();
          await waitForMapReady(page);
        }
        await expect(title(page)).toHaveText(ARN.name);
        await expect.poll(async () => Math.abs((await mapCentre(page)).lon - ARN.longitude)).toBeLessThan(0.5);
        await expect.poll(() => query(page)).toBe("?airport=ARN");
      }
    });

    test("a flight that isn't in the air: says so within the screen, and the address is plain again", async ({ page }) => {
      await mock(page);
      await open(page, "/?flight=SAS9999&plane=abcdef");
      await expect(notice(page)).toContainText("SAS9999 isn't being tracked now. It may have landed, or not have taken off yet.");
      await expect(panel(page)).toHaveCount(0);
      await expect.poll(() => query(page)).toBe("");
      const box = (await notice(page).boundingBox())!;
      expect(box.x).toBeGreaterThanOrEqual(0);
      expect(box.x + box.width).toBeLessThanOrEqual(device.viewport.width);
      const fits = await notice(page).evaluate((el) => el.scrollWidth <= el.clientWidth);
      expect(fits).toBe(true);
      await notice(page).getByRole("button", { name: "Dismiss" }).click();
      await expect(notice(page)).toBeHidden();
    });
  });
}

test.describe("opening a link", () => {
  test.use(DESKTOP);

  test("the plane now flies something else: the flight's own plane opens, the latest one heard", async ({ page }) => {
    await mock(page);
    const at = (minutesAgo: number) => new Date(Date.now() - minutesAgo * 60_000).toISOString();
    await page.route("**/api/flights/aaaaaa/live*", (route) => route.fulfill({ json: { ...PLANE, icao24: "aaaaaa", callsign: "THY1", observedAt: at(0) } }));
    await page.route("**/api/flights/search*", (route) =>
      route.fulfill({
        json: [
          { ...PLANE, icao24: "bbbbbb", observedAt: at(300) },
          { ...PLANE, icao24: "cccccc", callsign: `${CALLSIGN}A`, observedAt: at(0) },
          { ...PLANE, observedAt: at(1) },
        ],
      }),
    );
    await open(page, `/?flight=${CALLSIGN}&plane=aaaaaa`);
    await expect(title(page)).toHaveText(CALLSIGN);
    await expect.poll(() => query(page)).toBe(FLIGHT_QUERY);
  });

  test("no answer from the server: says so, keeps the link, and a reload opens it", async ({ page }) => {
    await mock(page);
    const failing = `**/api/flights/${PLANE.icao24}/live*`;
    await page.route(failing, (route) => route.fulfill({ status: 500 }));
    await open(page, `/${FLIGHT_QUERY}`);
    await expect(notice(page)).toContainText(`${CALLSIGN} can't be looked up right now.`);
    expect(query(page)).toBe(FLIGHT_QUERY);
    await page.unroute(failing);
    await page.reload();
    await waitForMapReady(page);
    await expect(title(page)).toHaveText(CALLSIGN);
    await expect(notice(page)).toBeHidden();
  });

  test("an unknown airport is said to be unknown; a link that makes no sense opens the plain map", async ({ page }) => {
    await mock(page);
    await open(page, "/?airport=QQQ");
    await expect(notice(page)).toContainText("No airport found for QQQ.");
    await expect.poll(() => query(page)).toBe("");

    await open(page, "/?flight=%3Cb%3Ehello%3C%2Fb%3E");
    await expect.poll(() => query(page)).toBe("");
    await expect(notice(page)).toBeHidden();
    await expect(panel(page)).toHaveCount(0);
  });

  test("the flight open at the last visit isn't offered over the linked one", async ({ page }) => {
    await mock(page);
    await page.addInitScript(
      ([icao24, callsign]) => localStorage.setItem("flighttracker:lastFlight", JSON.stringify({ icao24, callsign, savedAt: Date.now() })),
      [PLANE.icao24, CALLSIGN],
    );
    await open(page, "/?airport=ARN");
    await expect(title(page)).toHaveText(ARN.name);
    await expect(page.locator(".flight-resume")).toHaveCount(0);
  });
});

test.describe("Share", () => {
  test.describe("on a phone", () => {
    test.use(PHONE);

    test("opens the phone's share sheet with the flight's link and nothing else from the address", async ({ page }) => {
      await mock(page);
      const shares = await recordShares(page);
      await open(page, `/${FLIGHT_QUERY}&vpdebug=1`);
      await expect(title(page)).toHaveText(CALLSIGN);
      await page.getByRole("button", { name: "Show more" }).click();
      await expect(shareButton(page)).toBeVisible();
      expect((await settledBox(shareButton(page))).height).toBeGreaterThanOrEqual(44);
      await shareButton(page).click();
      const origin = new URL(page.url()).origin;
      await expect.poll(shares).toEqual([{ title: CALLSIGN, url: `${origin}/${FLIGHT_QUERY}` }]);
      await expect(notice(page)).toBeHidden();
    });
  });

  test.describe("on a computer", () => {
    test.use(DESKTOP);

    test("fits beside the favourites without a third line of text", async ({ page }) => {
      await mock(page);
      await open(page, `/${FLIGHT_QUERY}`);
      await expect(shareButton(page)).toBeVisible();
      expect((await settledBox(shareButton(page))).height).toBeLessThan(55);
    });

    test("copies the airport's link and says so", async ({ page }) => {
      await mock(page);
      const shares = await recordShares(page);
      await open(page, "/?airport=ARN");
      await expect(title(page)).toHaveText(ARN.name);
      await shareButton(page).click();
      await expect(notice(page)).toContainText("Link copied");
      expect(await shares()).toEqual([`${new URL(page.url()).origin}/?airport=ARN`]);
    });
  });
});
