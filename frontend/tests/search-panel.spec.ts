import { expect, test } from "@playwright/test";
import { LIVE_FIXTURE, mockFlightApi, renderedPlanes, searchFlight, seedWatched, waitForMapReady } from "./helpers";

// One search panel behind the magnifier: a flight number searches the
// schedule (the old Watch panel's lookup), each hit can be watched and, once
// airborne, offers Go to; a callsign no board knows still finds the live plane.

test.setTimeout(60_000);

const plane = LIVE_FIXTURE.find((p) => p.callsign === "SAS2112")!; // airborne in the fixture

const row = (airborne: boolean) => ({
  flightNumber: "SK527",
  callsign: "SAS527",
  direction: "departures",
  airport: "ARN",
  departureIata: "ARN",
  arrivalIata: "LHR",
  scheduled: "2026-11-02T14:20:00Z",
  estimated: null,
  actual: null,
  gate: "F58",
  terminal: "5",
  statusCode: airborne ? "DEP" : "SCH",
  status: airborne ? "Departed" : "Scheduled",
  icao24: airborne ? plane.icao24 : null,
  airborne,
});

test("a flight number shows its schedule row; Watch lists it and badges the magnifier", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await mockFlightApi(page);
  const queries: string[] = [];
  await page.route("**/api/schedule/search*", (route) => {
    queries.push(new URL(route.request().url()).search);
    return route.fulfill({ json: [row(false)] });
  });
  await page.goto("/");
  await waitForMapReady(page);

  // One button for search and watch: no separate watch toggle in the stack.
  const fab = page.locator(".flight-search-fab");
  await expect(page.getByRole("button", { name: /^Watch flights/ })).toHaveCount(0);
  await expect(fab).toHaveAttribute("aria-label", "Search flights");
  await expect(fab.locator(".flight-search-count")).toHaveCount(0);

  await fab.click();
  await expect(page.locator(".flight-search-panel")).toHaveAttribute("role", "dialog");
  // "Point at a plane" heads the panel, above the flight-number field, so the
  // results and the growing watch list never push it below the fold.
  const pick = (await page.locator(".point-pick-button").boundingBox())!;
  const field = (await page.getByRole("textbox", { name: "Flight number" }).boundingBox())!;
  expect(pick.y + pick.height).toBeLessThanOrEqual(field.y);
  expect(pick.y + pick.height).toBeLessThanOrEqual(844);
  const hit = await searchFlight(page, "Sk527", "SK527 ARN → LHR");
  await expect(hit).toContainText("SK527 ARN → LHR");
  await expect(hit).toContainText("gate F58");
  await expect(hit).toContainText("Scheduled");
  await expect(hit.locator(".flight-search-goto")).toHaveCount(0); // not airborne
  expect(queries[0]).toContain("flight=Sk527");

  await hit.getByRole("button", { name: "Watch", exact: true }).click();
  await expect(hit.getByRole("button", { name: "Watching", exact: true })).toBeDisabled();
  const item = page.locator(".flight-search-item");
  await expect(item).toContainText("SK527 ARN → LHR");
  await expect(item.locator(".flight-search-ground")).toHaveText("not airborne yet");
  await expect(fab.locator(".flight-search-count")).toHaveText("1");

  // The badge and its label stay on the magnifier once the panel is closed.
  await page.locator(".flight-search-panel-close").click();
  await expect(fab).toHaveAttribute("aria-label", "Search flights, 1 watched");
  await expect(fab.locator(".flight-search-count")).toBeVisible();

  // Removing it from the list clears the badge.
  await fab.click();
  await item.getByRole("button", { name: "Stop watching SK527" }).click();
  await expect(item).toHaveCount(0);
  await expect(fab.locator(".flight-search-count")).toHaveCount(0);
});

test("an airborne schedule result offers Go to, which selects its plane", async ({ page }) => {
  await mockFlightApi(page);
  await page.route("**/api/schedule/search*", (route) => route.fulfill({ json: [row(true)] }));
  await page.goto("/");
  await waitForMapReady(page);

  const hit = await searchFlight(page, "SK527", "SK527 ARN → LHR");
  await expect(hit).toContainText("Departed");
  await expect(hit.getByRole("button", { name: "Watch", exact: true })).toBeVisible(); // unwatched, and still offers Go to
  await hit.getByRole("button", { name: "Go to" }).click();

  await expect
    .poll(async () => (await renderedPlanes(page)).some((p) => p.icao24 === plane.icao24 && p.selected), { timeout: 10_000 })
    .toBe(true);
});

test("a callsign no board lists still finds the live plane", async ({ page }) => {
  await mockFlightApi(page);
  await page.route("**/api/schedule/search*", (route) => route.fulfill({ json: [] }));
  await page.goto("/");
  await waitForMapReady(page);

  await searchFlight(page, "SAS2112");
  const hit = page.locator(".flight-search-hit--live");
  await expect(hit).toContainText("SAS2112");
  await expect(hit).toContainText("in the air now");
  await expect(hit.getByRole("button", { name: "Watch" })).toHaveCount(0);
  await hit.getByRole("button", { name: "Go to" }).click();

  await expect
    .poll(async () => (await renderedPlanes(page)).some((p) => p.icao24 === plane.icao24 && p.selected), { timeout: 10_000 })
    .toBe(true);
});

test("a schedule lookup that fails still shows the live hits, with a note", async ({ page }) => {
  await mockFlightApi(page);
  await page.route("**/api/schedule/search*", (route) => route.fulfill({ status: 500, json: null }));
  await page.goto("/");
  await waitForMapReady(page);

  // The live lookup still answers, so the plane is listed; the failed schedule
  // lookup is a one-line note beside it, not silence.
  await searchFlight(page, "SAS2112");
  await expect(page.locator(".flight-search-hit--live")).toContainText("SAS2112");
  await expect(page.locator(".flight-search-message")).toHaveText("Schedule lookup failed (500)");
});

test("a live lookup that fails with no schedule rows reports the search failure", async ({ page }) => {
  await mockFlightApi(page);
  // The schedule answers with nothing; the live lookup is what fails, so the
  // panel must say the search failed rather than claim no flights matched.
  await page.route("**/api/flights/search*", (route) => route.fulfill({ status: 500, json: null }));
  await page.goto("/");
  await waitForMapReady(page);

  const input = page.getByRole("textbox", { name: "Flight number" });
  await input.fill("SAS2112");
  await input.press("Enter");

  await expect(page.locator(".flight-search-message")).toHaveText("Search failed (500)");
  await expect(page.locator(".flight-search-hit")).toHaveCount(0);
});

const detailsFixture = {
  departure: {
    iata: "STN", airportName: "London Stansted", terminal: "1", gate: "12",
    scheduled: "2026-12-06T10:05:00Z", revised: "2026-12-06T10:20:00Z", actual: "2026-12-06T10:24:00Z"
  },
  arrival: {
    iata: "ARN", airportName: "Stockholm Arlanda", terminal: "5", gate: "D18",
    scheduled: "2026-12-06T12:50:00Z", revised: null, actual: null
  },
  status: "Expected",
  aircraftModel: "Boeing 737-800",
  registration: "EI-EMK",
  fetchedAt: "2026-12-06T08:00:00Z"
};

test("a watched flight shows both ends with gate, terminal and delay from details", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await mockFlightApi(page);
  await seedWatched(page, [{
    flightNumber: "FR4693",
    date: "2026-12-06",
    airport: "ARN",
    label: "STN → ARN"
  }]);

  await page.route("**/api/schedule/search*", (route) => {
    const url = new URL(route.request().url());
    if (url.searchParams.get("flight") === "FR4693") {
      return route.fulfill({ json: [{
        flightNumber: "FR4693", callsign: null, direction: "arrivals", airport: "ARN",
        departureIata: "STN", arrivalIata: "ARN",
        scheduled: "2026-12-06T10:05:00Z", estimated: null, actual: null,
        gate: "12", terminal: "1", statusCode: "SCH", status: "Scheduled",
        icao24: null, airborne: false
      }]});
    }
    return route.fulfill({ json: [] });
  });

  await page.route("**/api/schedule/details*", (route) => route.fulfill({ json: detailsFixture }));

  await page.goto("/");
  await waitForMapReady(page);

  const fab = page.locator(".flight-search-fab");
  await fab.click();

  const item = page.locator(".flight-search-item");
  await expect(item).toContainText("FR4693");
  const detail = item.locator(".flight-search-detail");
  // Both end lines with IATA, gate and terminal
  await expect(detail).toContainText("dep STN");
  await expect(detail).toContainText("gate 12");
  await expect(detail).toContainText("T1");
  await expect(detail).toContainText("arr ARN");
  await expect(detail).toContainText("gate D18");
  await expect(detail).toContainText("T5");
  // Aircraft detail line
  await expect(detail).toContainText("Boeing 737-800");
  await expect(detail).toContainText("EI-EMK");
  await expect(detail).toContainText("Expected");
});

test("a watched flight whose details return 204 falls back to the single Swedavia line", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await mockFlightApi(page);
  await seedWatched(page, [{
    flightNumber: "FR4693",
    date: "2026-12-06",
    airport: "ARN",
    label: "STN → ARN"
  }]);

  await page.route("**/api/schedule/search*", (route) => {
    const url = new URL(route.request().url());
    if (url.searchParams.get("flight") === "FR4693") {
      return route.fulfill({ json: [{
        flightNumber: "FR4693", callsign: null, direction: "arrivals", airport: "ARN",
        departureIata: "STN", arrivalIata: "ARN",
        scheduled: "2026-12-06T10:05:00Z", estimated: null, actual: null,
        gate: "12", terminal: "1", statusCode: "SCH", status: "Scheduled",
        icao24: null, airborne: false
      }]});
    }
    return route.fulfill({ json: [] });
  });

  await page.route("**/api/schedule/details*", (route) => route.fulfill({ status: 204 }));

  await page.goto("/");
  await waitForMapReady(page);

  const fab = page.locator(".flight-search-fab");
  await fab.click();

  const item = page.locator(".flight-search-item");
  const detail = item.locator(".flight-search-detail");
  // The old single-line format: "arr <time> · gate 12 · Scheduled"
  await expect(detail).toContainText("arr");
  await expect(detail).toContainText("gate 12");
  await expect(detail).toContainText("Scheduled");
  // Must NOT contain the details-format terminal prefixes
  await expect(detail).not.toContainText("T1");
});

test("a search result not watched makes no details request", async ({ page }) => {
  await mockFlightApi(page);

  const detailsUrls: string[] = [];
  await page.route("**/api/schedule/details*", (route) => {
    detailsUrls.push(route.request().url());
    return route.fulfill({ status: 204 });
  });

  await page.route("**/api/schedule/search*", (route) => route.fulfill({ json: [row(false)] }));

  await page.goto("/");
  await waitForMapReady(page);

  await searchFlight(page, "SK527", "SK527 ARN → LHR");
  const hits = page.locator(".flight-search-hits");
  await expect(hits).toContainText("SK527");

  // No details request was made — details are only for watched flights
  expect(detailsUrls).toHaveLength(0);
});
