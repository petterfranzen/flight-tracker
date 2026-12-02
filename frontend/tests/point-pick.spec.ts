import { expect, test, type Page } from "@playwright/test";
import { LIVE_FIXTURE, mockFlightApi, setMapView, waitForMapReady, waitForPlanes } from "./helpers";

/**
 * "Point at a plane" (section9-hq#462 MVP): the phone's position and compass
 * heading rank the planes the app holds by bearing, inside a ±15° cone,
 * and tapping one selects it through the usual funnel.
 *
 * Geolocation is mocked with context.setGeolocation; the compass with
 * synthetic orientation events (Android's deviceorientationabsolute, or iOS's
 * webkitCompassHeading behind a stubbed requestPermission). The camera is not
 * granted, so getUserMedia fails and the overlay says so — the list must work
 * without it.
 *
 * From USER (south-east of the fixture's Stockholm traffic) the fixture planes
 * sit at fixed bearings; mocked positions never move (no live pushes).
 * Heading 290°: SWR589X 294.3°, SEKHU 296.2°, SEKEO 297.9°, LGL8SA 279.2° are
 * inside the cone in that order; DFL5980 (317.5°) and SAS2112 (214.9°) are not.
 */
test.describe.configure({ timeout: 120_000 });

const PHONE = { width: 390, height: 844 };
const USER = { latitude: 59.2, longitude: 18.3 };

async function openWithTraffic(page: Page): Promise<void> {
  await page.setViewportSize(PHONE);
  await mockFlightApi(page);
  await page.goto("/");
  await waitForMapReady(page, 60_000);
  // Individual-marker zoom over the whole fixture, so the app holds every plane.
  await setMapView(page, 59.5, 17.9, 9);
  await waitForPlanes(page, 5, 30_000);
  await page.locator(".boot-screen").waitFor({ state: "detached", timeout: 20_000 });
}

/** On a phone the entry sits at the foot of the search panel, behind its FAB. */
async function openPointPick(page: Page): Promise<void> {
  await page.locator(".flight-search-fab").click();
  await page.getByRole("button", { name: "Point at a plane" }).click();
}

/** Android-style absolute reading with the phone upright: the camera points at 360 − alpha. */
async function pointAndroid(page: Page, heading: number): Promise<void> {
  await page.evaluate((alpha) => {
    window.dispatchEvent(new DeviceOrientationEvent("deviceorientationabsolute", { alpha, beta: 90, gamma: 0, absolute: true }));
  }, (360 - heading) % 360);
}

/**
 * The first reading: the app only listens once requestPermission has answered
 * (asynchronously, in Chromium too), so a single event can land before that and
 * be lost. Repeat it until the readout shows the heading.
 */
async function pointAndroidOnceListening(page: Page, heading: number): Promise<void> {
  await expect(async () => {
    await pointAndroid(page, heading);
    await expect(page.locator(".point-pick-heading")).toHaveText(`Heading ${heading}°`, { timeout: 1_000 });
  }).toPass({ timeout: 10_000 });
}

function candidateIds(page: Page): Promise<string[]> {
  return page.locator(".point-pick-candidate").evaluateAll((els) => els.map((el) => el.getAttribute("data-icao24") ?? ""));
}

test("ranks the planes by bearing from the user and selecting one selects that plane", async ({ page, context }) => {
  // Chromium gates orientation behind requestPermission too, answered by these.
  await context.grantPermissions(["geolocation", "accelerometer", "gyroscope", "magnetometer"]);
  await context.setGeolocation(USER);
  await openWithTraffic(page);

  await page.locator(".flight-search-fab").click();
  const button = page.getByRole("button", { name: "Point at a plane" });
  const box = (await button.boundingBox())!;
  expect(box.height).toBeGreaterThanOrEqual(44);
  expect(box.x + box.width).toBeLessThanOrEqual(PHONE.width);
  await button.click();

  const dialog = page.getByRole("dialog", { name: "Point at a plane" });
  await expect(dialog).toBeVisible();

  await pointAndroidOnceListening(page, 290);
  await expect.poll(() => candidateIds(page), { message: "cone around 290°, nearest in angle first" }).toEqual(["4b169a", "4aad15", "4aacaf", "4d00d9"]);
  await expect(page.locator(".point-pick-candidate").first()).toContainText("SWR589X");
  await expect(page.locator(".point-pick-candidate").first()).toContainText("km");

  // Across north: 5° finds BLX612 (356.1°) then NJE074P (353.6°); NOZ9HZ is
  // 10.7° off but 105 km away, past the range.
  await pointAndroid(page, 5);
  await expect.poll(async () => (await candidateIds(page)).slice(0, 2)).toEqual(["4ac9c5", "494106"]);
  expect(await candidateIds(page)).not.toContain("4791ac");
  expect((await candidateIds(page)).length).toBeLessThanOrEqual(5);

  // Back to 290 and pick the third: the overlay closes and that plane's details panel opens.
  await pointAndroid(page, 290);
  await expect.poll(() => candidateIds(page)).toEqual(["4b169a", "4aad15", "4aacaf", "4d00d9"]);
  const target = LIVE_FIXTURE.find((p) => p.icao24 === "4aacaf")!;
  await page.locator('.point-pick-candidate[data-icao24="4aacaf"]').click();
  await expect(dialog).toHaveCount(0);
  await expect(page.locator(".flight-search-panel")).toBeHidden();
  await expect(page.getByRole("complementary", { name: "Aircraft Details" }).getByRole("heading", { name: target.callsign! })).toBeVisible();
});

test("iOS: asks for orientation permission from the tap and reads webkitCompassHeading; Escape closes", async ({ page, context }) => {
  await context.grantPermissions(["geolocation"]);
  await context.setGeolocation(USER);
  await page.addInitScript(() => {
    const w = window as unknown as { __orientationAsked: number };
    w.__orientationAsked = 0;
    (DeviceOrientationEvent as unknown as { requestPermission: () => Promise<string> }).requestPermission = () => {
      w.__orientationAsked++;
      return Promise.resolve("granted");
    };
  });
  await openWithTraffic(page);

  await openPointPick(page);
  await expect.poll(() => page.evaluate(() => (window as unknown as { __orientationAsked: number }).__orientationAsked)).toBe(1);

  await page.evaluate(() => {
    const e = new Event("deviceorientation");
    Object.defineProperty(e, "webkitCompassHeading", { value: 290 });
    window.dispatchEvent(e);
  });
  await expect.poll(() => candidateIds(page)).toEqual(["4b169a", "4aad15", "4aacaf", "4d00d9"]);

  // No camera was granted: the overlay says so and still lists the planes.
  await expect(page.locator(".point-pick-status")).toContainText(/camera/i);

  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog", { name: "Point at a plane" })).toHaveCount(0);
  // The search panel closed when the overlay opened, so focus goes back to its FAB.
  await expect(page.locator(".flight-search-fab")).toBeFocused();
});

test("a denied location or compass shows a clear message and no list", async ({ page, context }) => {
  await context.clearPermissions();
  await page.addInitScript(() => {
    (DeviceOrientationEvent as unknown as { requestPermission: () => Promise<string> }).requestPermission = () => Promise.resolve("denied");
  });
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(String(e)));
  await openWithTraffic(page);

  await openPointPick(page);
  await expect(page.locator(".point-pick-status")).toContainText(/denied/i);
  await expect(page.locator(".point-pick-candidate")).toHaveCount(0);
  expect(errors).toEqual([]);
});
