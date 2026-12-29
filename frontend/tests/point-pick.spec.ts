import { expect, test, type Page } from "@playwright/test";
import { phoneAngles, type Phone } from "./phoneSensors";
import { LIVE_FIXTURE, mockFlightApi, setMapView, waitForMapReady, waitForPlanes, type FlightPositionFixture } from "./helpers";

/**
 * "Point at a plane" (section9-hq#462 MVP) in the app: the phone's position and
 * the camera's direction rank the planes the app holds, and tapping one selects
 * it through the usual funnel. Planes on the ground, too old (MAX_AGE_S) or too
 * far (MAX_RANGE_KM) are never offered. The ranking and the sensor handling have
 * their own specs without a browser page: point-pick-ranking and camera-heading.
 *
 * Geolocation is mocked with context.setGeolocation; the orientation sensors
 * with a stream of synthetic events (`streamPhone`), which a real phone sends
 * at up to 60 Hz. The camera is not granted, so getUserMedia fails and the
 * overlay says so: the list must work without it.
 *
 * From USER (south-east of the fixture's Stockholm traffic) the planes sit at
 * fixed bearings. Heading 290°: SWR589X 294.3°, SEKHU 296.2°, SEKEO 297.9° and
 * LGL8SA 279.2°. The decoys sit in the cone too, so each absence is the filter
 * alone: STALED 293° (five minutes old), GRNDEE 294° (grounded) and RANGEY
 * 290.5° at 60 km. ESTDEC 291° is estimated (COVERAGE_LOST), which is what a
 * landing plane becomes after 60 s without a report, so it must be offered.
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
 * offered (real fixture geometry), an estimated one, and one plane of each kind
 * the filter has to drop, planted inside the 290° cone so its absence means something.
 */
function pointPickFixture(now: number): PointPickPlane[] {
  const fresh = new Date(now).toISOString();
  const stale = new Date(now - 5 * 60_000).toISOString();
  const kept = ["4b169a", "4aad15", "4aacaf", "4d00d9", "06a2e8", "4ab561"];
  const base = LIVE_FIXTURE.filter((p) => kept.includes(p.icao24)).map((p) => ({ ...p, observedAt: fresh }));
  return [
    ...base,
    // Estimated (COVERAGE_LOST), fresh and 25 km out on 291°: offered.
    plane("e57001", "ESTDEC", 59.27993, 17.88911, fresh, { state: "COVERAGE_LOST" }),
    // Observed but stale: last seen five minutes ago, bearing 293°.
    plane("e57002", "STALED", 59.2976, 17.84602, stale),
    // Fresh and near, bearing 294°, but on the ground.
    plane("e57003", "GRNDEE", 59.31604, 17.7848, fresh, { onGround: true }),
    // Fresh, observed and 60 km out on 290.5°: nearer in angle than any kept
    // plane, so it would be listed — its absence is the range check alone.
    plane("e57004", "RANGEY", 59.38521, 17.30751, fresh),
  ];
}

/** Six fresh planes in one cone (heading 260°, all 20 km out), to pin the MAX_CANDIDATES cap. */
function capFixture(now: number): PointPickPlane[] {
  const fresh = new Date(now).toISOString();
  return [1, 3, 5, 7, 9, 11].map((off, i) => {
    const at = pointFrom(260 + off, 20);
    return plane(`4ca11${i}`, `CAP${i}`, at.latitude, at.longitude, fresh, { state: "LIVE" });
  });
}

/** The point `km` from USER on `bearing`. */
function pointFrom(bearing: number, km: number): { latitude: number; longitude: number } {
  const b = (bearing * Math.PI) / 180;
  return {
    latitude: USER.latitude + (km * Math.cos(b)) / 111.2,
    longitude: USER.longitude + (km * Math.sin(b)) / (111.2 * Math.cos((USER.latitude * Math.PI) / 180)),
  };
}

async function openWithTraffic(page: Page, buildFixture: (now: number) => PointPickPlane[] = pointPickFixture, view = { lat: 59.5, lon: 17.9, zoom: 9 }): Promise<void> {
  await mockFlightApi(page);
  // Registered after mockFlightApi's own /live route, so this one wins.
  const fixture = buildFixture(Date.now());
  await page.route("**/api/flights/live*", (route) => route.fulfill({ json: fixture }));
  await page.goto("/");
  await waitForMapReady(page, 60_000);
  // Individual-marker zoom over the whole fixture, so the app holds every plane.
  await setMapView(page, view.lat, view.lon, view.zoom);
  await waitForPlanes(page, 1, 30_000);
  await page.locator(".boot-screen").waitFor({ state: "detached", timeout: 20_000 });
}

/** On a phone the entry sits at the top of the search panel, behind its FAB. */
async function openPointPick(page: Page): Promise<void> {
  await page.locator(".flight-search-fab").click();
  await page.getByRole("button", { name: "Point at a plane" }).click();
}

type SensorWindow = { __phone?: Record<string, number | null>; __phoneTimer?: number };

/**
 * Holds the phone as described: a steady stream of events, as the real sensors
 * send, until the next call changes what it says. It also covers the app only
 * listening once requestPermission has answered.
 */
async function streamPhone(page: Page, phone: Phone, compass?: { heading: number; accuracy: number }): Promise<void> {
  const reading = { ...phoneAngles(phone), heading: compass?.heading ?? null, accuracy: compass?.accuracy ?? null };
  await page.evaluate((next) => {
    const w = window as unknown as SensorWindow;
    w.__phone = next;
    w.__phoneTimer ??= window.setInterval(() => {
      const { alpha, beta, gamma, heading, accuracy } = w.__phone!;
      if (heading == null) {
        window.dispatchEvent(new DeviceOrientationEvent("deviceorientationabsolute", { alpha, beta, gamma, absolute: true }));
        return;
      }
      const e = new DeviceOrientationEvent("deviceorientation", { alpha, beta, gamma });
      Object.defineProperty(e, "webkitCompassHeading", { value: heading });
      Object.defineProperty(e, "webkitCompassAccuracy", { value: accuracy });
      window.dispatchEvent(e);
    }, 20);
  }, reading);
}

/** An Android phone held upright towards `heading`. */
async function pointAndroid(page: Page, heading: number): Promise<void> {
  await streamPhone(page, { azimuth: heading, elevation: 0 });
  await expect(page.locator(".point-pick-heading")).toHaveText(`Heading ${heading}°`, { timeout: 10_000 });
}

function candidateIds(page: Page): Promise<string[]> {
  return page.locator(".point-pick-candidate").evaluateAll((els) => els.map((el) => el.getAttribute("data-icao24") ?? ""));
}

test("offers the airborne planes where the camera points, and selecting one selects that plane", async ({ page, context }) => {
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

  await pointAndroid(page, 290);
  await expect.poll(() => candidateIds(page), { message: "around 290°" }).toEqual(expect.arrayContaining(["4b169a", "4aad15", "4aacaf", "e57001"]));
  const ids = await candidateIds(page);
  expect(ids, "stale, grounded and 60 km planes are not offered").not.toContain("e57002");
  expect(ids).not.toContain("e57003");
  expect(ids, "RANGEY is nearest in angle, so only the range filter can drop it").not.toContain("e57004");
  expect(ids.length).toBeLessThanOrEqual(5);
  await expect(page.locator(".point-pick-candidate").first()).toContainText("km");

  // Across north: 5° finds SAS2132 (351.9°) then QTR27E (351.8°), both fresh
  // observed fixes inside the range; the decoys are west of the user.
  await pointAndroid(page, 5);
  await expect.poll(() => candidateIds(page)).toEqual(expect.arrayContaining(["4ab561", "06a2e8"]));

  // Nothing within 90° the other way: the message says so, list empty.
  await pointAndroid(page, 180);
  await expect(page.locator(".point-pick-status")).toContainText("No plane we can see in that direction");
  await expect(page.locator(".point-pick-candidate")).toHaveCount(0);

  // Back to 290 and pick the third: the overlay closes and that plane's details panel opens.
  await pointAndroid(page, 290);
  await expect.poll(() => candidateIds(page)).toContain("4aacaf");
  const target = LIVE_FIXTURE.find((p) => p.icao24 === "4aacaf")!;
  await page.locator('.point-pick-candidate[data-icao24="4aacaf"]').click();
  await expect(dialog).toHaveCount(0);
  await expect(page.locator(".flight-search-panel")).toBeHidden();
  await expect(page.getByRole("complementary", { name: "Aircraft Details" }).getByRole("heading", { name: target.callsign! })).toBeVisible();
});

test("iOS: asks for orientation permission from the tap and copes with a compass value alone; Escape closes", async ({ page, context }) => {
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
    const e = new Event("deviceorientation"); // no angles at all
    Object.defineProperty(e, "webkitCompassHeading", { value: 290 });
    window.dispatchEvent(e);
  });
  await expect.poll(() => candidateIds(page)).toEqual(expect.arrayContaining(["4b169a", "4aad15", "4aacaf"]));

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

test("caps the list at five, dropping the plane furthest from the camera", async ({ page, context }) => {
  await context.grantPermissions(["geolocation", "accelerometer", "gyroscope", "magnetometer"]);
  await context.setGeolocation(USER);
  await openWithTraffic(page, capFixture);
  await openPointPick(page);
  await pointAndroid(page, 260);
  await expect.poll(() => candidateIds(page), { message: "six in the cone" }).toEqual(["4ca110", "4ca111", "4ca112", "4ca113", "4ca114"]);
});

async function stubIosPermission(page: Page): Promise<void> {
  await page.addInitScript(() => {
    (DeviceOrientationEvent as unknown as { requestPermission: () => Promise<string> }).requestPermission = () => Promise.resolve("granted");
  });
}

/**
 * The owner's report: a plane coming in to land, low on the horizon, on an
 * iPhone. The camera is 6° above the horizon, so the phone's top edge leans back
 * over the user and the compass value (the top edge's) reads the opposite way;
 * the plane has been silent for a minute, so it is COVERAGE_LOST.
 */
test("iOS: a landing plane held in the viewfinder is listed", async ({ page, context }) => {
  await context.grantPermissions(["geolocation"]);
  await context.setGeolocation(USER);
  await stubIosPermission(page);
  const at = pointFrom(290, 5);
  await openWithTraffic(page, (now) => [
    plane("1a4d00", "LANDER", at.latitude, at.longitude, new Date(now - 65_000).toISOString(), { state: "COVERAGE_LOST", headingDeg: 20 }),
  ], { lat: USER.latitude, lon: USER.longitude, zoom: 9 });
  await openPointPick(page);

  // Tapping the button the phone is held at reading angle, then raised.
  const alphaZero = 137;
  await streamPhone(page, { azimuth: 250, elevation: -45, alphaZero }, { heading: 250, accuracy: 12 });
  await expect(page.locator(".point-pick-heading")).toHaveText("Heading 250°");
  await streamPhone(page, { azimuth: 290, elevation: 6, alphaZero }, { heading: 110, accuracy: 12 });
  await expect(page.locator(".point-pick-heading")).toHaveText("Heading 290°");
  await expect.poll(() => candidateIds(page)).toEqual(["1a4d00"]);
  await expect(page.locator(".point-pick-status")).not.toContainText("not a match");
  await expect(page.locator(".point-pick-area"), "the map shows the surroundings").toBeEmpty();
});

test("nothing in line: the nearest planes are offered as nearby, with which way to turn", async ({ page, context }) => {
  await context.grantPermissions(["geolocation", "accelerometer", "gyroscope", "magnetometer"]);
  await context.setGeolocation(USER);
  await openWithTraffic(page, (now) => {
    const at = pointFrom(340, 12);
    const behind = pointFrom(110, 5);
    const fresh = new Date(now).toISOString();
    return [plane("1a4d01", "ASIDE", at.latitude, at.longitude, fresh), plane("1a4d02", "BEHIND", behind.latitude, behind.longitude, fresh)];
  });
  await openPointPick(page);
  await pointAndroid(page, 270);
  await expect(page.locator(".point-pick-status")).toContainText("Nearby, but not a match");
  await expect.poll(() => candidateIds(page), { message: "not the plane behind the user" }).toEqual(["1a4d01"]);
  await expect(page.locator(".point-pick-candidate")).toContainText("turn right 70°");
  await expect(page.getByRole("list", { name: "Aircraft nearby" })).toBeVisible();
  await expect(page.locator(".flight-search-panel"), "never picked automatically").toBeHidden();
  await expect(page.getByRole("dialog", { name: "Point at a plane" })).toBeVisible();
});

test("iOS: raised before the compass could settle, it says so and still offers planes nearby", async ({ page, context }) => {
  await context.grantPermissions(["geolocation"]);
  await context.setGeolocation(USER);
  await stubIosPermission(page);
  await openWithTraffic(page);
  await openPointPick(page);
  await streamPhone(page, { azimuth: 290, elevation: 6, alphaZero: 40 }, { heading: 110, accuracy: 12 });
  await expect(page.locator(".point-pick-status")).toContainText("Lay the phone flat");
  await expect(page.locator(".point-pick-status")).toContainText("not a match");
  await expect(page.locator(".point-pick-candidate")).toHaveCount(3);
  await expect(page.locator(".point-pick-heading")).toHaveText("Heading —");
});

test("iOS: raised while the compass was still far off, the wrong heading is dropped and levelling again puts it right", async ({ page, context }) => {
  await context.grantPermissions(["geolocation"]);
  await context.setGeolocation(USER);
  await stubIosPermission(page);
  await openWithTraffic(page);
  await openPointPick(page);
  const alphaZero = 40;
  const heading = page.locator(".point-pick-heading");
  // The compass says 90° too little, and has settled once the phone is up.
  await streamPhone(page, { azimuth: 250, elevation: -45, alphaZero }, { heading: 160, accuracy: 12 });
  await expect(heading).toHaveText("Heading 160°");
  await streamPhone(page, { azimuth: 290, elevation: 6, alphaZero }, { heading: 110, accuracy: 12 });
  await expect(heading).toHaveText("Heading —", { timeout: 20_000 });
  await expect(page.locator(".point-pick-status")).toContainText("Lay the phone flat");

  await streamPhone(page, { azimuth: 250, elevation: -45, alphaZero }, { heading: 250, accuracy: 12 });
  await expect(heading).toHaveText("Heading 250°");
  await streamPhone(page, { azimuth: 290, elevation: 6, alphaZero }, { heading: 110, accuracy: 12 });
  await expect(heading).toHaveText("Heading 290°");
  await expect(page.locator(".point-pick-status")).not.toContainText("Lay the phone flat");
});

test("a map that does not show the user's surroundings is called out, and nothing is fetched for them", async ({ page, context }) => {
  await context.grantPermissions(["geolocation", "accelerometer", "gyroscope", "magnetometer"]);
  await context.setGeolocation({ latitude: 48.1, longitude: 11.6 }); // Munich; the map shows Stockholm
  await openWithTraffic(page);
  const requests: string[] = [];
  page.on("request", (r) => requests.push(decodeURIComponent(r.url()) + (r.postData() ?? "")));
  await openPointPick(page);
  await pointAndroid(page, 290);
  await expect(page.locator(".point-pick-area")).toContainText("Planes near you may be missing");
  expect(requests.filter((u) => /48\.\d|11\.6/.test(u)), "no request carries the user's position").toEqual([]);
});
