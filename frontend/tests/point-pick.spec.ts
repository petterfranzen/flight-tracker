import { expect, test, type Page } from "@playwright/test";
import { LIVE_FIXTURE, mockFlightApi, setMapView, waitForMapReady, waitForPlanes, type FlightPositionFixture } from "./helpers";

/**
 * "Point at a plane" (section9-hq#462 MVP; confidence filter section9-hq#495):
 * the phone's position and compass heading rank the planes the app holds by
 * bearing, inside a ±15° cone, and tapping one selects it through the usual
 * funnel. Only planes we can be confident are really there are offered: an
 * observed fix (state LIVE, or no state and not onGround) that is fresh
 * (observedAt within MAX_AGE_S) and close (within MAX_RANGE_KM). The dataset
 * below plants one plane of every kind the filter has to drop — estimated,
 * stale, grounded and 60 km away — beside the fresh LIVE planes that must stay.
 *
 * Geolocation is mocked with context.setGeolocation; the compass with
 * synthetic orientation events (Android's deviceorientationabsolute, or iOS's
 * webkitCompassHeading behind a stubbed requestPermission). The camera is not
 * granted, so getUserMedia fails and the overlay says so — the list must work
 * without it.
 *
 * From USER (south-east of the fixture's Stockholm traffic) the planes sit at
 * fixed bearings. Heading 290°: SWR589X 294.3°, SEKHU 296.2°, SEKEO 297.9° are
 * inside the cone in that order. The four decoys all sit in the cone and rank
 * nearer in angle than the kept planes, so each absence is the filter alone:
 * ESTDEC 291° (estimated), STALED 293° (stale), GRNDEE 294° (grounded) and
 * RANGEY 290.5° at 60 km (past the range). LGL8SA (279.2°) is in the cone too,
 * further out.
 */
test.describe.configure({ timeout: 120_000 });

const PHONE = { width: 390, height: 844 };
// The button only exists on a touch device (ui/touchDevice.ts).
test.use({ viewport: PHONE, hasTouch: true, isMobile: true });
const USER = { latitude: 59.2, longitude: 18.3 };

/** A fixture plane; `state` is the live snapshot's TrackState, absent on partial sources. */
type PointPickPlane = FlightPositionFixture & { state?: string };

function plane(icao24: string, callsign: string, latitude: number, longitude: number, observedAt: string, over: Partial<PointPickPlane> = {}): PointPickPlane {
  return { id: 0, icao24, callsign, observedAt, latitude, longitude, altitudeM: 10_000, velocityMs: 230, headingDeg: 0, verticalRateMs: 0, onGround: false, agentSource: "point-pick", ...over };
}

/**
 * The planes "Point at a plane" judges: the fresh LIVE planes that must be
 * offered (real fixture geometry) plus one plane of each kind the filter has
 * to drop, planted inside the 290° cone so its absence is meaningful.
 */
function pointPickFixture(now: number): PointPickPlane[] {
  const fresh = new Date(now).toISOString();
  const stale = new Date(now - 5 * 60_000).toISOString();
  const kept = ["4b169a", "4aad15", "4aacaf", "4d00d9", "06a2e8", "4ab561"];
  const base = LIVE_FIXTURE.filter((p) => kept.includes(p.icao24)).map((p) => ({ ...p, observedAt: fresh }));
  return [
    ...base,
    // Estimated (COVERAGE_LOST), fresh and 25 km out on 291°: in the cone, dropped.
    plane("e57001", "ESTDEC", 59.27993, 17.88911, fresh, { state: "COVERAGE_LOST" }),
    // Observed but stale: last seen five minutes ago, bearing 293°.
    plane("e57002", "STALED", 59.2976, 17.84602, stale),
    // Fresh and near, bearing 294°, but on the ground.
    plane("e57003", "GRNDEE", 59.31604, 17.7848, fresh, { onGround: true }),
    // Fresh, observed and 60 km out on 290.5°: nearer in angle than any kept
    // plane, so it would rank first — its absence is the range check alone.
    plane("e57004", "RANGEY", 59.38521, 17.30751, fresh),
  ];
}

/**
 * Four confident planes inside one cone, to pin the 3-candidate cap
 * (MAX_CANDIDATES). From USER, heading 260°, their bearings are 263°, 266°,
 * 269° and 272° — 3°, 6°, 9° and 12° off the heading, at 20, 30, 40 and 25 km —
 * so the nearest three fill the list and the fourth (furthest in angle) is the
 * only one the cap can drop. All four are state LIVE, off the ground, fresh and
 * within the 50 km range, so no other filter may exclude them. The rest of the
 * fresh fixture planes sit outside this cone; none of them falls in it.
 */
function capFixture(now: number): PointPickPlane[] {
  const fresh = new Date(now).toISOString();
  const base = LIVE_FIXTURE.map((p) => ({ ...p, observedAt: fresh }));
  return [
    ...base,
    plane("4ca111", "CAPONE", 59.17761, 17.95158, fresh, { state: "LIVE" }),
    plane("4ca112", "CAPTWO", 59.18012, 17.77468, fresh, { state: "LIVE" }),
    plane("4ca113", "CAPTHR", 59.19183, 17.59773, fresh, { state: "LIVE" }),
    plane("4ca114", "CAPFOU", 59.20711, 17.86109, fresh, { state: "LIVE" }),
  ];
}

async function openWithTraffic(page: Page, buildFixture: (now: number) => PointPickPlane[] = pointPickFixture): Promise<void> {
  await mockFlightApi(page);
  // Registered after mockFlightApi's own /live route, so this one wins.
  const fixture = buildFixture(Date.now());
  await page.route("**/api/flights/live*", (route) => route.fulfill({ json: fixture }));
  await page.goto("/");
  await waitForMapReady(page, 60_000);
  // Individual-marker zoom over the whole fixture, so the app holds every plane.
  await setMapView(page, 59.5, 17.9, 9);
  await waitForPlanes(page, 5, 30_000);
  await page.locator(".boot-screen").waitFor({ state: "detached", timeout: 20_000 });
}

/** On a phone the entry sits at the top of the search panel, behind its FAB. */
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

test("offers only fresh observed planes in the cone, and selecting one selects that plane", async ({ page, context }) => {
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
  await expect.poll(() => candidateIds(page), { message: "cone around 290°, nearest in angle first" }).toEqual(["4b169a", "4aad15", "4aacaf"]);
  const ids = await candidateIds(page);
  expect(ids, "estimated, stale, grounded and 60 km planes are not offered").not.toContain("e57001");
  expect(ids).not.toContain("e57002");
  expect(ids).not.toContain("e57003");
  expect(ids, "RANGEY is nearest in angle, so only the range filter can drop it").not.toContain("e57004");
  expect(ids).not.toContain("4d00d9");
  expect(ids.length).toBeLessThanOrEqual(3);
  await expect(page.locator(".point-pick-candidate").first()).toContainText("SWR589X");
  await expect(page.locator(".point-pick-candidate").first()).toContainText("km");

  // Across north: 5° finds SAS2132 (351.9°) then QTR27E (351.8°), both fresh
  // observed fixes inside the range; the decoys are west of the user.
  await pointAndroid(page, 5);
  await expect.poll(() => candidateIds(page)).toEqual(["4ab561", "06a2e8"]);

  // No plane we can see clearly the other way: the message says so, list empty.
  await pointAndroid(page, 180);
  await expect(page.locator(".point-pick-status")).toContainText("No plane we can see clearly in that direction");
  await expect(page.locator(".point-pick-candidate")).toHaveCount(0);

  // Back to 290 and pick the third: the overlay closes and that plane's details panel opens.
  await pointAndroid(page, 290);
  await expect.poll(() => candidateIds(page)).toEqual(["4b169a", "4aad15", "4aacaf"]);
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
  await expect.poll(() => candidateIds(page)).toEqual(["4b169a", "4aad15", "4aacaf"]);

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

/**
 * The 3-candidate cap (MAX_CANDIDATES): a cone with four confident planes must
 * offer exactly the three nearest in angle, in that order, and drop the fourth.
 * With MAX_CANDIDATES set to 5 this test fails (the fourth appears and the list
 * is no longer capped at three) — which is the point: it pins the cap.
 */
test("offers exactly the three nearest planes in the cone, dropping the fourth", async ({ page, context }) => {
  await context.grantPermissions(["geolocation", "accelerometer", "gyroscope", "magnetometer"]);
  await context.setGeolocation(USER);
  await openWithTraffic(page, capFixture);

  await openPointPick(page);
  await expect(page.getByRole("dialog", { name: "Point at a plane" })).toBeVisible();

  await pointAndroidOnceListening(page, 260);
  await expect
    .poll(() => candidateIds(page), { message: "cone around 260°, nearest in angle first" })
    .toEqual(["4ca111", "4ca112", "4ca113"]);
  const ids = await candidateIds(page);
  expect(ids, "exactly three offered despite four confident planes in the cone").toHaveLength(3);
  expect(ids, "CAPFOU (272°, furthest in angle) is beyond the cap").not.toContain("4ca114");
});
