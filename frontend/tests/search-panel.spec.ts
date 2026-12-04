import { expect, test, type Page } from "@playwright/test";
import { LIVE_FIXTURE, mockFlightApi, renderedPlanes, waitForMapReady } from "./helpers";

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

async function searchFlight(page: Page, flight: string): Promise<void> {
  const input = page.getByRole("textbox", { name: "Flight number" });
  await input.fill(flight);
  await input.press("Enter");
}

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
  await searchFlight(page, "Sk527");

  const hit = page.locator(".flight-search-hit");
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

  await searchFlight(page, "SK527");
  const hit = page.locator(".flight-search-hit");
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
