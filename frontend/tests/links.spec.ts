import { expect, test, type Page } from "@playwright/test";
import { clockAtFixtures, flightStatusOf, LIVE_FIXTURE, mapCentre, mockFlightApi, planeTarget, setMapView, settledBox, waitForMapReady, waitForPlanes } from "./helpers";

/**
 * Links to a flight and to an airport: the address follows what is open,
 * opening it shows the same, and Share hands it on with nothing else in it.
 */

const PHONE = { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true };
const DESKTOP = { viewport: { width: 1280, height: 800 } };
const PLANE = LIVE_FIXTURE.find((p) => p.icao24 === "4aad15")!;
const CALLSIGN = PLANE.callsign!.trim();
/** The hour the page's clock stands at (clockAtFixtures), which a link made now carries. */
const CLOCK_HOUR = "2026-08-30T15";
const FLIGHT_QUERY = `?flight=${CALLSIGN}&plane=${PLANE.icao24}&at=${CLOCK_HOUR}`;
const ARN = { icaoCode: "ESSA", iataCode: "ARN", name: "Stockholm Arlanda Airport", municipality: "Stockholm", country: "SE", latitude: 59.6519, longitude: 17.9186 };
const BEFORE = "/before-the-app";

const panel = (page: Page) => page.locator(".details-panel");
const title = (page: Page) => page.locator(".details-panel-title");
const notice = (page: Page) => page.locator(".link-notice");
const shareButton = (page: Page) => page.getByRole("button", { name: /^Share a link to / });
const query = (page: Page) => new URL(page.url()).search;

async function mock(page: Page): Promise<void> {
  await clockAtFixtures(page);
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
    await expect.poll(() => query(page)).toBe(`?vpdebug=1&${FLIGHT_QUERY.slice(1)}`);

    await page.route("**/api/airports/search*", (route) => route.fulfill({ json: [ARN] }));
    const steps = await page.evaluate(() => history.length);
    await page.locator(".flight-search-airport-input").fill("ARN");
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
    let polls = 0; // each report a second newer
    await page.route(`**/api/flights/${PLANE.icao24}/live*`, (route) => route.fulfill({ json: { ...PLANE, callsign, observedAt: new Date(Date.parse(PLANE.observedAt) + 1000 * ++polls).toISOString() } }));
    await open(page, `/?plane=${PLANE.icao24}`);
    await expect(title(page)).toHaveText(PLANE.icao24.toUpperCase());
    await expect.poll(() => query(page)).toBe(`?plane=${PLANE.icao24}`);
    callsign = CALLSIGN;
    await expect.poll(() => query(page), { timeout: 20_000 }).toBe(`?plane=${PLANE.icao24}&flight=${CALLSIGN}&at=${CLOCK_HOUR}`);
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

/** What the server knows of one plane: its latest report, coverage-gap state, dossier and leg. */
interface Known {
  icao24: string;
  callsign?: string | null;
  minutesAgo?: number;
  onGround?: boolean;
  state?: string;
  /** What the server says the flight is doing, where that isn't plain from `state`. */
  flightState?: "SHOULD_BE_LANDING" | "UNKNOWN";
  registration?: string;
  /** Take-off of the current or latest leg; none: never seen in the air. */
  tookOff?: string;
}

test.describe("a flight's link opened later", () => {
  test.use(DESKTOP);

  const DAY = "2026-12-29";
  const LINK = `/?flight=BAW784&plane=406abc&at=${DAY}T14`;
  const linkAt = (at: string) => `/?flight=BAW784&plane=406abc&at=${at}`;
  const LINK_WITHOUT_TIME = "/?flight=BAW784&plane=406abc";
  const OVER = "This link was for BAW784 on 29 Dec. It isn't flying any more.";
  const today = (page: Page) => notice(page).getByRole("button", { name: "Show today's BAW784" });

  /** The page's clock starts at `now`, with these planes known. */
  async function world(page: Page, now: string, planes: Known[]): Promise<void> {
    await mockFlightApi(page);
    await page.clock.install({ time: new Date(now) });
    const reports = planes.map((p) => ({
      ...PLANE,
      altitudeM: 10_000,
      icao24: p.icao24,
      callsign: p.callsign === undefined ? "BAW784" : p.callsign,
      onGround: p.onGround ?? false,
      observedAt: new Date(Date.parse(now) - (p.minutesAgo ?? 0) * 60_000).toISOString(),
    }));
    const stateOf = (p: Known) => p.state ?? (p.onGround ? "ON_GROUND" : "LIVE");
    const status = (p: Known, i: number) => ({ ...flightStatusOf(stateOf(p), reports[i].observedAt), ...(p.flightState && { state: p.flightState }) });
    const found = reports.map((r, i) => ({ ...r, flightStatus: status(planes[i], i) }));
    await page.route("**/api/flights/search*", (route) => route.fulfill({ json: found.filter((r) => r.callsign?.startsWith("BAW784")) }));
    for (const [i, p] of planes.entries()) {
      const tookOff = p.tookOff ?? null;
      await page.route(`**/api/flights/${p.icao24}/live*`, (route) => route.fulfill({ json: reports[i] }));
      await page.route(`**/api/flights/${p.icao24}/status`, (route) =>
        route.fulfill({ json: { icao24: p.icao24, state: stateOf(p), flightStatus: status(p, i) } }),
      );
      await page.route(`**/api/flights/${p.icao24}/history*`, (route) =>
        route.fulfill({ json: tookOff ? [{ ...reports[i], observedAt: tookOff, onGround: false }, reports[i]] : [reports[i]] }),
      );
      await page.route(`**/api/aircraft/${p.icao24}`, (route) =>
        route.fulfill({
          json: { icao24: p.icao24, registration: p.registration ?? null, legStartAt: tookOff, flightMinutes: tookOff ? 90 : null },
        }),
      );
    }
  }

  const opened = async (page: Page, icao24: string): Promise<void> => {
    await expect(panel(page)).toBeVisible();
    await expect.poll(() => new URL(page.url()).searchParams.get("plane")).toBe(icao24);
  };

  const isOver = async (page: Page): Promise<void> => {
    await expect(notice(page)).toContainText(OVER);
    await expect(panel(page)).toHaveCount(0);
    await expect.poll(() => query(page)).toBe("");
  };

  test("an hour later, still flying: it opens, with nothing to say", async ({ page }) => {
    await world(page, `${DAY}T15:00:00Z`, [{ icao24: "406abc", tookOff: `${DAY}T13:30:00Z` }]);
    await open(page, LINK);
    await opened(page, "406abc");
    await expect(notice(page)).toBeHidden();
  });

  test("an hour later, just landed: its panel opens, and the message says it is over", async ({ page }) => {
    await world(page, `${DAY}T15:00:00Z`, [{ icao24: "406abc", onGround: true, minutesAgo: 5, tookOff: `${DAY}T13:30:00Z` }]);
    await open(page, LINK);
    await opened(page, "406abc");
    await expect(notice(page)).toContainText(OVER);
  });

  test("shared at the gate and not yet away: it opens and isn't called over", async ({ page }) => {
    await world(page, `${DAY}T12:00:00Z`, [{ icao24: "406abc", onGround: true }]);
    await open(page, linkAt(`${DAY}T11`));
    await opened(page, "406abc");
    await expect(notice(page)).toBeHidden();
  });

  test("the same evening, landed hours ago: it is over", async ({ page }) => {
    await world(page, `${DAY}T21:00:00Z`, [{ icao24: "406abc", onGround: true, minutesAgo: 240, tookOff: `${DAY}T13:30:00Z` }]);
    await open(page, LINK);
    await isOver(page);
    await expect(today(page)).toHaveCount(0);
  });

  test("the next morning, another plane flying it and the first one parked: over, and today's is one press away", async ({ page }) => {
    await world(page, "2026-12-30T10:00:00Z", [
      { icao24: "406abc", onGround: true, minutesAgo: 1200, tookOff: `${DAY}T12:00:00Z` },
      { icao24: "407def", registration: "G-XWBA", tookOff: "2026-12-30T09:00:00Z" },
    ]);
    await open(page, LINK);
    await isOver(page);
    await page.clock.runFor(20_000); // longer than a notice without a button stays
    await today(page).click();
    await opened(page, "407def");
    await expect(notice(page)).toBeHidden();
    expect(new URL(page.url()).searchParams.get("at")).toBe("2026-12-30T10");
  });

  test("the next morning, the same plane flying it again: also over, not opened as the shared one", async ({ page }) => {
    await world(page, "2026-12-30T10:00:00Z", [{ icao24: "406abc", tookOff: "2026-12-30T09:00:00Z" }]);
    await open(page, LINK);
    await isOver(page);
    await today(page).click();
    await opened(page, "406abc");
  });

  test("the next morning, nobody flying it: over, with nothing to press", async ({ page }) => {
    await world(page, "2026-12-30T10:00:00Z", [{ icao24: "406abc", onGround: true, minutesAgo: 1200, tookOff: `${DAY}T12:00:00Z` }]);
    await open(page, LINK);
    await isOver(page);
    await expect(today(page)).toHaveCount(0);
  });

  test("past midnight and still in the air: the same flight", async ({ page }) => {
    await world(page, "2026-12-30T02:00:00Z", [{ icao24: "406abc", tookOff: `${DAY}T22:00:00Z`, }]);
    await open(page, linkAt(`${DAY}T22`));
    await opened(page, "406abc");
    await expect(notice(page)).toBeHidden();
  });

  test("a take-off too long ago for one flight is not taken as the shared one", async ({ page }) => {
    await world(page, "2026-12-31T10:00:00Z", [{ icao24: "406abc", tookOff: `${DAY}T10:00:00Z` }]);
    await open(page, LINK);
    await isOver(page);
  });

  test("another plane the same day: it opens, and the message names it", async ({ page }) => {
    await world(page, `${DAY}T15:00:00Z`, [
      { icao24: "406abc", callsign: "BAW12", tookOff: `${DAY}T14:30:00Z` },
      { icao24: "407def", registration: "G-XWBA", tookOff: `${DAY}T14:00:00Z` },
    ]);
    await open(page, LINK);
    await opened(page, "407def");
    await expect(notice(page)).toContainText("BAW784 is now flown by G-XWBA.");
  });

  test("of several reports the freshest one flying wins, not the plane parked for 20 hours", async ({ page }) => {
    await world(page, `${DAY}T15:00:00Z`, [
      { icao24: "406abc", onGround: true, minutesAgo: 1200, tookOff: "2026-12-28T17:00:00Z" },
      { icao24: "407aaa", minutesAgo: 50, tookOff: `${DAY}T13:00:00Z` },
      { icao24: "407def", minutesAgo: 1, tookOff: `${DAY}T14:00:00Z` },
      { icao24: "407bbb", state: "LANDED_INFERRED", tookOff: `${DAY}T14:00:00Z` },
      { icao24: "407ccc", callsign: "BAW784A" },
    ]);
    await open(page, LINK);
    await opened(page, "407def");
    await expect(notice(page)).toContainText("BAW784 is now flown by 407DEF.");
  });

  test("the plane named without a callsign now: it opens by its address", async ({ page }) => {
    await world(page, `${DAY}T15:00:00Z`, [{ icao24: "406abc", callsign: null, tookOff: `${DAY}T14:00:00Z` }]);
    await open(page, LINK);
    await opened(page, "406abc");
    await expect(notice(page)).toBeHidden();
  });

  test("silent over an ocean for hours: it opens", async ({ page }) => {
    await world(page, `${DAY}T20:00:00Z`, [{ icao24: "406abc", minutesAgo: 240, state: "COVERAGE_LOST", tookOff: `${DAY}T14:00:00Z` }]);
    await open(page, LINK);
    await opened(page, "406abc");
    await expect(notice(page)).toBeHidden();
  });

  test("silent for hours and overdue: it opens, and isn't offered as the one flying today", async ({ page }) => {
    const plane: Known = { icao24: "406abc", minutesAgo: 240, state: "COVERAGE_LOST", flightState: "UNKNOWN", tookOff: `${DAY}T14:00:00Z` };
    await world(page, `${DAY}T20:00:00Z`, [plane]);
    await open(page, LINK);
    await opened(page, "406abc");
    await expect(notice(page)).toBeHidden();
    await open(page, LINK_WITHOUT_TIME);
    await expect(notice(page)).toContainText("BAW784 isn't being tracked now.");
  });

  test("a link without a time: the plane flying it opens though silent over an ocean for hours", async ({ page }) => {
    await world(page, `${DAY}T20:00:00Z`, [{ icao24: "406abc", minutesAgo: 240, state: "COVERAGE_LOST", tookOff: `${DAY}T14:00:00Z` }]);
    await open(page, LINK_WITHOUT_TIME);
    await opened(page, "406abc");
    await expect(notice(page)).toBeHidden();
  });

  test("a link without a time: the plane flying it opens, named when it is another one", async ({ page }) => {
    await world(page, "2026-12-30T10:00:00Z", [
      { icao24: "406abc", onGround: true, minutesAgo: 1200, tookOff: `${DAY}T12:00:00Z` },
      { icao24: "407def", registration: "G-XWBA", tookOff: "2026-12-30T09:00:00Z" },
    ]);
    await open(page, LINK_WITHOUT_TIME);
    await opened(page, "407def");
    await expect(notice(page)).toContainText("BAW784 is now flown by G-XWBA.");
  });

  test("a link without a time, nobody flying it: not tracked now, and no time is made up", async ({ page }) => {
    await world(page, "2026-12-30T10:00:00Z", [{ icao24: "406abc", onGround: true, minutesAgo: 1200, tookOff: `${DAY}T12:00:00Z` }]);
    await open(page, LINK_WITHOUT_TIME);
    await expect(notice(page)).toContainText("BAW784 isn't being tracked now.");
    await expect(panel(page)).toHaveCount(0);
  });

  test("a link without a time to a plane without a callsign opens by its address", async ({ page }) => {
    await world(page, "2026-12-30T10:00:00Z", [{ icao24: "406abc", callsign: null }]);
    await open(page, LINK_WITHOUT_TIME);
    await opened(page, "406abc");
    await expect(notice(page)).toBeHidden();
  });

  test("shared at the gate before midnight, away after it: the same flight", async ({ page }) => {
    await world(page, "2026-12-30T01:00:00Z", [{ icao24: "406abc", tookOff: "2026-12-30T00:20:00Z" }]);
    await open(page, linkAt(`${DAY}T23`));
    await opened(page, "406abc");
    await expect(notice(page)).toBeHidden();
  });

  test("a time that doesn't exist is no time: the plane flying it opens", async ({ page }) => {
    await world(page, "2026-12-30T10:00:00Z", [{ icao24: "406abc", tookOff: "2026-12-30T09:00:00Z" }]);
    await open(page, linkAt("2026-02-31T10"));
    await opened(page, "406abc");
    await expect(notice(page)).toBeHidden();
  });

  test.describe("in Stockholm", () => {
    test.use({ timezoneId: "Europe/Stockholm" });

    test("the message names the day the reader would call it", async ({ page }) => {
      await world(page, "2026-12-30T20:00:00Z", [{ icao24: "406abc", onGround: true, minutesAgo: 900, tookOff: "2026-12-30T00:20:00Z" }]);
      await open(page, linkAt(`${DAY}T23`));
      await expect(notice(page)).toContainText("This link was for BAW784 on 30 Dec. It isn't flying any more.");
    });
  });

  test.describe("reloading your own page keeps what it had open, with nothing to say", () => {
    const later: Record<string, { now: string; planes: Known[] }> = {
      "landed three hours ago": { now: `${DAY}T18:00:00Z`, planes: [{ icao24: "406abc", onGround: true, minutesAgo: 180, tookOff: `${DAY}T13:30:00Z` }] },
      "silent for 13 hours": { now: "2026-12-30T04:00:00Z", planes: [{ icao24: "406abc", state: "COVERAGE_LOST", flightState: "UNKNOWN", minutesAgo: 780, tookOff: `${DAY}T13:30:00Z` }] },
      "landed, with another plane flying it the next day": {
        now: "2026-12-30T14:30:00Z",
        planes: [
          { icao24: "406abc", onGround: true, minutesAgo: 1200, tookOff: `${DAY}T13:30:00Z` },
          { icao24: "407def", tookOff: "2026-12-30T13:30:00Z" },
        ],
      },
    };
    for (const [name, { now, planes }] of Object.entries(later)) {
      test(name, async ({ page }) => {
        await world(page, `${DAY}T14:30:00Z`, [{ icao24: "406abc", tookOff: `${DAY}T13:30:00Z` }]);
        await open(page, LINK);
        await opened(page, "406abc");

        await world(page, now, planes);
        // The browser forgets the page's history entry when the address changes
        // just as a reload starts, so let it first follow the clock.
        await expect.poll(() => new URL(page.url()).searchParams.get("at")).toBe(now.slice(0, 13));
        // No answer the first time: the page still knows it is its own the second time.
        let answers = false;
        await page.route("**/api/flights/406abc/live*", (route) => (answers ? route.fallback() : route.fulfill({ status: 500 })));
        await page.reload();
        await waitForMapReady(page);
        await expect(notice(page)).toContainText("BAW784 can't be looked up right now.");
        page.once("framenavigated", () => (answers = true)); // the new page, not this one trying again
        await page.reload();
        await waitForMapReady(page);
        await opened(page, "406abc");
        await expect(notice(page)).toBeHidden();
      });
    }

    test("the same address opened as a link, in a new tab, says it is over", async ({ page, context }) => {
      await world(page, `${DAY}T14:30:00Z`, [{ icao24: "406abc", tookOff: `${DAY}T13:30:00Z` }]);
      await open(page, LINK);
      await opened(page, "406abc");
      const other = await context.newPage();
      await world(other, `${DAY}T18:00:00Z`, [{ icao24: "406abc", onGround: true, minutesAgo: 180, tookOff: `${DAY}T13:30:00Z` }]);
      await open(other, page.url());
      await isOver(other);
    });
  });

  test.describe("on a phone", () => {
    test.use(PHONE);

    test("the message and its button fit the screen", async ({ page }) => {
      await world(page, "2026-12-30T10:00:00Z", [{ icao24: "407def", tookOff: "2026-12-30T09:00:00Z" }]);
      await open(page, LINK);
      await isOver(page);
      const box = await settledBox(notice(page));
      const button = await settledBox(today(page));
      expect(box.x).toBeGreaterThanOrEqual(0);
      expect(box.x + box.width).toBeLessThanOrEqual(390);
      expect(box.height).toBeLessThanOrEqual(130);
      expect(button.height).toBeGreaterThanOrEqual(44);
      expect(button.x + button.width).toBeLessThanOrEqual(box.x + box.width);
      expect(await today(page).evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
    });

    for (const viewport of [PHONE.viewport, { width: 360, height: 640 }]) {
      test(`landed: the message is above the panel and nothing covers it, small and expanded, at ${viewport.width} px`, async ({ page }) => {
        await page.setViewportSize(viewport);
        await world(page, `${DAY}T15:00:00Z`, [{ icao24: "406abc", onGround: true, minutesAgo: 5, tookOff: `${DAY}T13:30:00Z` }]);
        await open(page, LINK);
        await opened(page, "406abc");
        await expect(notice(page)).toContainText(OVER);
        const abovePanel = async (): Promise<void> => {
          const message = await settledBox(notice(page));
          expect(message.y).toBeGreaterThanOrEqual(0);
          expect(message.y + message.height).toBeLessThanOrEqual((await settledBox(panel(page))).y);
          const covered = () => notice(page).evaluate((el) => {
            const { left, top, width, height } = el.getBoundingClientRect();
            const inset = 4; // the rounded corners aren't the message's
            return [0, 0.25, 0.5, 0.75, 1].flatMap((x) =>
              [0, 0.5, 1]
                .map((y) => document.elementFromPoint(left + inset + x * (width - 2 * inset), top + inset + y * (height - 2 * inset)))
                .filter((hit) => !el.contains(hit))
                .map((hit) => hit?.className ?? "off the screen"),
            );
          });
          await expect.poll(covered, "what lies over it, once the loading screen has gone").toEqual([]);
        };
        await abovePanel();
        await page.getByRole("button", { name: "Show more" }).click();
        await abovePanel();
      });
    }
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
