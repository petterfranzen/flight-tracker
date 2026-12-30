import { expect, test, type Page } from "@playwright/test";
import { clickAirport, freezeClock, LIVE_FIXTURE, mockFlightApi, renderedAirports, setMapView, settledBox, waitForMapReady } from "./helpers";

// The airport sheet's departures and arrivals (GET /api/airports/flights):
// the flights being tracked now, not a timetable.

const PLANE = LIVE_FIXTURE.find((p) => p.icao24 === "4aad15")!;
const ARN = { originAirport: "ESSA", originAirportIata: "ARN", originAirportName: "Stockholm Arlanda" };
const TO_ARN = { destinationAirport: "ESSA", destinationAirportIata: "ARN", destinationAirportName: "Stockholm Arlanda" };
const LHR = { destinationAirport: "EGLL", destinationAirportIata: "LHR", destinationAirportName: "London Heathrow" };
const FROM_OSD = { originAirport: "ESNZ", originAirportIata: "OSD", originAirportName: "Åre Östersund" };

type Row = Record<string, unknown>;
/** `heardAgo`: minutes since the last report, turned into `observedAt` as it is served. */
const flight = (icao24: string, callsign: string, over: Row): Row => ({ ...PLANE, icao24, callsign, onGround: false, atAirport: false, landed: false, etaMinutes: null, due: false, heardAgo: 0, ...over });
const many = (n: number, over: Row): Row[] => Array.from({ length: n }, (_, i) => flight(`4b00${10 + i}`, `SAS${200 + i}`, over));

const FLIGHTS = {
  departures: [flight(PLANE.icao24, PLANE.callsign!, { ...ARN, ...LHR }), flight("4aad99", "SAS901", { ...ARN, ...LHR, onGround: true, atAirport: true })],
  departureCount: 2,
  arrivals: [
    flight("4aad95", "SAS905", { ...FROM_OSD, ...TO_ARN, etaMinutes: 3 }),
    flight("4aad96", "SAS904", { ...FROM_OSD, ...TO_ARN, etaMinutes: 74 }),
    flight("4aad98", "SAS902", { ...FROM_OSD, ...TO_ARN }),
    flight("4aad97", "SAS903", { ...FROM_OSD, ...TO_ARN, onGround: true }),
    flight("4aad94", "SAS906", { ...FROM_OSD, ...TO_ARN, landed: true }),
  ],
  arrivalCount: 5,
};

const list = (page: Page, name: "Departures" | "Arrivals") => page.getByRole("region", { name: new RegExp(`^${name}`) });
const rows = (page: Page, name: "Departures" | "Arrivals") => list(page, name).getByRole("button");

/** As the server decides it (FlightStates.java). */
function stateOf(row: Row): string {
  if (row.landed) return "LANDED";
  if (row.onGround) return "ON_GROUND";
  if (row.due) return "SHOULD_BE_LANDING";
  return (row.heardAgo as number) > 10 ? "QUIET" : "IN_AIR";
}

type Answer = { status?: number; json: unknown };
function served({ status, json }: Answer): Answer {
  if (!json) return { status, json };
  const { departures, arrivals, ...counts } = json as { departures: Row[]; arrivals: Row[] };
  const stamp = ({ heardAgo, ...row }: Row): Row => {
    const observedAt = new Date(Date.now() - (heardAgo as number) * 60_000).toISOString();
    return { ...row, observedAt, flightStatus: { state: stateOf({ heardAgo, ...row }), airport: row.onGround ? (row.atAirport ? "ARN" : "OSD") : null, lastHeardAt: observedAt } };
  };
  return { status, json: { ...counts, departures: departures.map(stamp), arrivals: arrivals.map(stamp) } };
}

async function openArlanda(page: Page, answer: () => Answer): Promise<string[]> {
  const asked: string[] = [];
  await mockFlightApi(page);
  await page.route("**/api/airports/flights*", (route) => {
    asked.push(new URL(route.request().url()).searchParams.get("code") ?? "");
    return route.fulfill(served(answer()));
  });
  await page.goto("/");
  await waitForMapReady(page);
  await setMapView(page, 59.65, 17.92, 9);
  await expect.poll(async () => (await renderedAirports(page)).some((a) => a.code === "ARN")).toBe(true);
  await expect(async () => {
    await clickAirport(page, "ARN");
    await expect(page.locator(".details-panel-eyebrow")).toHaveText(/airport/i, { timeout: 1_000 });
  }).toPass({ timeout: 10_000 });
  return asked;
}

test("the airport sheet lists arrivals with the minutes to landing, then departures, and a row opens its plane", async ({ page }) => {
  await openArlanda(page, () => ({ json: FLIGHTS }));
  await expect(page.locator(".details-panel-flights h3")).toHaveText(["Arrivals 5", "Departures 2"]);
  await expect(rows(page, "Arrivals")).toHaveText([
    /^SAS905 OSD → ARN ETA 3m$/,
    /^SAS904 OSD → ARN ETA 1h 14m$/,
    /^SAS902 OSD → ARN$/,
    /^SAS903 OSD → ARN On the ground at OSD$/,
    /^SAS906 OSD → ARN Landed$/,
  ]);
  await expect(rows(page, "Departures")).toHaveText([new RegExp(`^${PLANE.callsign} ARN → LHR$`), /^SAS901 ARN → LHR On the ground at ARN$/]);
  await expect(page.locator(".details-panel")).toContainText("Not the airport's timetable");

  await rows(page, "Departures").first().click();
  await expect(page.getByText(`ICAO24 ${PLANE.icao24.toUpperCase()}`)).toBeVisible();
  await expect(list(page, "Departures")).toHaveCount(0);
});

test("an arrival not heard from for a while says so instead of a plain ETA", async ({ page }) => {
  const arrivals = [
    flight("4aad91", "SAS911", { ...FROM_OSD, ...TO_ARN, due: true, heardAgo: 4 }),
    flight("4aad92", "SAS912", { ...FROM_OSD, ...TO_ARN, etaMinutes: 3, heardAgo: 4 }),
    flight("4aad93", "SAS913", { ...FROM_OSD, ...TO_ARN, etaMinutes: 9, heardAgo: 30 }),
    flight("4aad94", "SAS914", { ...FROM_OSD, ...TO_ARN, due: true, heardAgo: 25 }),
  ];
  await openArlanda(page, () => ({ json: { departures: [], departureCount: 0, arrivals, arrivalCount: 4 } }));
  await expect(rows(page, "Arrivals")).toHaveText([
    /^SAS911 OSD → ARN Should be landing, last heard 4m ago$/,
    /^SAS912 OSD → ARN ETA 3m$/,
    /^SAS913 OSD → ARN In the air, last heard 30m ago · ETA about 9m$/,
    /^SAS914 OSD → ARN Should be landing, last heard 25m ago$/,
  ]);
  const colour = (text: string) => rows(page, "Arrivals").getByText(text).evaluate((el) => getComputedStyle(el).color);
  expect(await colour("In the air, last heard 30m ago · ETA about 9m")).not.toBe(await colour("ETA 3m"));
});

const A = flight("4aad91", "SAS911", { ...FROM_OSD, ...TO_ARN, etaMinutes: 5 });
const B = flight("4aad92", "SAS912", { ...FROM_OSD, ...TO_ARN, etaMinutes: 8 });
const NEW = flight("4aad93", "SAS913", { ...FROM_OSD, ...TO_ARN, etaMinutes: 1 });
const BEFORE: Answer = { json: { departures: [], departureCount: 0, arrivals: [A, B], arrivalCount: 2 } };
/** B has overtaken A, and another has joined in front of both. */
const AFTER: Answer = { json: { departures: [], departureCount: 0, arrivals: [NEW, { ...B, etaMinutes: 3 }, { ...A, etaMinutes: 6 }], arrivalCount: 3 } };
const IN_NEW_ORDER = [/^SAS913 .*ETA 1m$/, /^SAS912 .*ETA 3m$/, /^SAS911 .*ETA 6m$/];

test("the rows keep their places while the mouse is on them, and for two seconds after", async ({ page }) => {
  let answer = BEFORE;
  await page.clock.install();
  const asked = await openArlanda(page, () => answer);
  await expect(rows(page, "Arrivals")).toHaveCount(2);
  await freezeClock(page);
  await rows(page, "Arrivals").first().hover();

  answer = AFTER;
  await page.clock.runFor(61_000);
  await expect.poll(() => asked.length).toBe(2);
  // The news is in the rows, the rows are where they were.
  await expect(rows(page, "Arrivals")).toHaveText([/^SAS911 .*ETA 6m$/, /^SAS912 .*ETA 3m$/]);

  await page.locator("#airport-details-panel-heading").hover();
  await page.clock.runFor(1_500);
  await expect(rows(page, "Arrivals")).toHaveText([/^SAS911/, /^SAS912/]);
  // Back on the list before the two seconds are up: they start again.
  await rows(page, "Arrivals").first().hover();
  await page.clock.runFor(1_500);
  await expect(rows(page, "Arrivals")).toHaveText([/^SAS911/, /^SAS912/]);
  await page.locator("#airport-details-panel-heading").hover();
  await page.clock.runFor(2_100);
  await expect(rows(page, "Arrivals")).toHaveText(IN_NEW_ORDER);
});

test("the rows keep their places while the keyboard is on them, and for two seconds after", async ({ page }) => {
  let answer = BEFORE;
  await page.clock.install();
  const asked = await openArlanda(page, () => answer);
  await expect(rows(page, "Arrivals")).toHaveCount(2);
  await freezeClock(page);
  const first = rows(page, "Arrivals").filter({ hasText: "SAS911" });
  await expect(async () => {
    await page.keyboard.press("Tab");
    await expect(first).toBeFocused({ timeout: 100 });
  }).toPass();

  answer = AFTER;
  // Twice: the first refresh redraws the row that has focus.
  for (const refreshes of [2, 3]) {
    await page.clock.runFor(61_000);
    await expect.poll(() => asked.length).toBe(refreshes);
    await expect(rows(page, "Arrivals")).toHaveText([/^SAS911 .*ETA 6m$/, /^SAS912 .*ETA 3m$/]);
    await expect(first).toBeFocused();
  }
  // So the next row is the one that was shown there.
  await page.keyboard.press("Tab");
  await expect(rows(page, "Arrivals").filter({ hasText: "SAS912" })).toBeFocused();

  await page.keyboard.press("Tab");
  await expect(rows(page, "Arrivals").filter({ hasText: "SAS912" })).not.toBeFocused();
  await page.clock.runFor(1_500);
  await expect(rows(page, "Arrivals")).toHaveText([/^SAS911/, /^SAS912/]);
  await page.clock.runFor(600);
  await expect(rows(page, "Arrivals")).toHaveText(IN_NEW_ORDER);
});

test("no flights, and a capped list, say so", async ({ page }) => {
  await openArlanda(page, () => ({ json: { departures: [], departureCount: 0, arrivals: many(20, { ...FROM_OSD, ...TO_ARN }), arrivalCount: 57 } }));
  await expect(list(page, "Departures")).toContainText("None tracked right now");
  await expect(list(page, "Arrivals").getByRole("heading")).toHaveText("Arrivals 20 of 57");
  await expect(rows(page, "Arrivals")).toHaveCount(20);
});

test("when the flights can't be fetched the sheet says so and keeps the rest", async ({ page }) => {
  await openArlanda(page, () => ({ status: 500, json: null }));
  await expect(page.locator(".details-panel")).toContainText("Flights can't be shown right now");
  await expect(page.locator("#airport-details-panel-heading")).toBeVisible();
});

test("an open sheet refreshes once a minute, keeps its place, and stops when closed", async ({ page }) => {
  let answer: Answer = { json: { ...FLIGHTS, arrivals: many(20, { ...FROM_OSD, ...TO_ARN }), arrivalCount: 20 } };
  await page.clock.install();
  const asked = await openArlanda(page, () => answer);
  await expect(rows(page, "Arrivals")).toHaveCount(20);
  expect(asked).toEqual(["ARN"]);
  await freezeClock(page);

  const kept = rows(page, "Arrivals").filter({ hasText: "SAS215" });
  await kept.focus();
  const scroller = page.locator(".details-panel-inner");
  const scrolled = await scroller.evaluate((el) => el.scrollTop);
  expect(scrolled).toBeGreaterThan(0);

  // The first arrival has landed and left the list: the others move up a row.
  answer = { json: { ...FLIGHTS, arrivals: many(20, { ...FROM_OSD, ...TO_ARN }).slice(1), arrivalCount: 19 } };
  await page.clock.runFor(61_000);
  await expect(rows(page, "Arrivals")).toHaveCount(19);
  expect(asked).toEqual(["ARN", "ARN"]);
  await expect(kept).toBeFocused();
  expect(await scroller.evaluate((el) => el.scrollTop)).toBe(scrolled);

  // A refresh that fails leaves the lists alone.
  answer = { status: 500, json: null };
  await page.clock.runFor(60_000);
  await expect.poll(() => asked.length).toBe(3);
  await expect(rows(page, "Arrivals")).toHaveCount(19);

  await page.locator(".details-panel-close").click();
  await expect(page.locator(".details-panel")).toHaveCount(0);
  await page.clock.runFor(180_000);
  expect(asked.length).toBe(3);
});

test.describe("phone", () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });

  test("the lists wait behind Details, with rows a thumb can hit", async ({ page }) => {
    await openArlanda(page, () => ({ json: FLIGHTS }));
    await expect(list(page, "Departures")).toBeHidden();
    await page.locator(".details-panel-expand-toggle").tap();
    await expect(rows(page, "Departures").first()).toBeVisible();
    for (const row of await rows(page, "Arrivals").all()) expect((await row.boundingBox())!.height).toBeGreaterThanOrEqual(44);
    expect(await page.locator(".details-panel").evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(0);
  });

  test("the rows stay under a finger, and for two seconds after it lifts", async ({ page }) => {
    let answer = BEFORE;
    await page.clock.install();
    const asked = await openArlanda(page, () => answer);
    await page.locator(".details-panel-expand-toggle").tap();
    await expect(rows(page, "Arrivals")).toHaveCount(2);
    await freezeClock(page);
    const row = rows(page, "Arrivals").first();
    await row.scrollIntoViewIfNeeded();
    const box = await settledBox(row);
    const cdp = await page.context().newCDPSession(page);
    await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: box.x + box.width / 2, y: box.y + box.height / 2 }] });

    answer = AFTER;
    await page.clock.runFor(61_000);
    await expect.poll(() => asked.length).toBe(2);
    await expect(rows(page, "Arrivals")).toHaveText([/^SAS911 .*ETA 5m$/, /^SAS912 .*ETA 8m$/]);

    await cdp.send("Input.dispatchTouchEvent", { type: "touchCancel", touchPoints: [] });
    await page.clock.runFor(1_500);
    await expect(rows(page, "Arrivals")).toHaveText([/^SAS911/, /^SAS912/]);
    await page.clock.runFor(600);
    await expect(rows(page, "Arrivals")).toHaveText(IN_NEW_ORDER);
  });
});
