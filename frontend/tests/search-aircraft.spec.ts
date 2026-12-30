import { expect, test, type Page } from "@playwright/test";
import { flightStatusOf, LIVE_FIXTURE, mockFlightApi, waitForMapReady } from "./helpers";

/**
 * The flight-number field finds planes by more than their callsign: flight
 * number, type, registration, airline. The server does the matching
 * (LiveFlightSearchTest); here: what the list and the hits show of it, and
 * that a search with no answer says so.
 */

const field = (page: Page) => page.getByRole("textbox", { name: "Flight number" });
const list = (page: Page) => page.locator("#flight-suggestions");
const suggestions = (page: Page) => list(page).getByRole("option");
const message = (page: Page) => page.locator(".flight-search-message");

const plane = (icao24: string, callsign: string, more: Record<string, unknown>) => ({ ...LIVE_FIXTURE[0], icao24, callsign, onGround: false, flightStatus: flightStatusOf(more.onGround ? "ON_GROUND" : "LIVE", LIVE_FIXTURE[0].observedAt), ...more });
const EMIRATES = plane("896457", "UAE160", { originAirport: "OMDB", originAirportIata: "DXB", destinationAirport: "ESSA", destinationAirportIata: "ARN", operator: "Emirates", model: "Airbus A380 861", registration: "A6-EUV" });
const BRITISH = plane("406a01", "BAW784", { operator: "British Airways", model: null, registration: null });
const PARKED = plane("4ac9e1", "SAS1", { operator: "SAS", model: "Airbus A320 251N", registration: "SE-ROA", onGround: true });
const ANSWERS: Record<string, unknown[]> = { A380: [EMIRATES], EMIRATES: [EMIRATES], BA784: [BRITISH], "SE-ROA": [PARKED] };

/** Opens the app with the search answering as in ANSWERS; returns the schedule searches sent. */
async function boot(page: Page): Promise<string[]> {
  const scheduleSearches: string[] = [];
  await mockFlightApi(page);
  await page.route("**/api/flights/search*", (route) =>
    route.fulfill({ json: ANSWERS[new URL(route.request().url()).searchParams.get("q")?.toUpperCase() ?? ""] ?? [] }),
  );
  await page.route("**/api/schedule/search*", (route) => {
    scheduleSearches.push(new URL(route.request().url()).searchParams.get("flight") ?? "");
    return route.fulfill({ json: [] });
  });
  await page.goto("/");
  await waitForMapReady(page);
  if (!(await field(page).isVisible())) await page.locator(".flight-search-fab").click();
  return scheduleSearches;
}

const KNOWN_ONLY = "Type and registration are known only for planes looked up here before.";

for (const { name, viewport } of [
  { name: "phone", viewport: { width: 390, height: 844 } },
  { name: "desktop", viewport: { width: 1280, height: 800 } },
]) {
  test.describe(name, () => {
    test.use({ viewport });

    test("a type, an airline, a registration or a flight number suggests the plane while it is typed, and says what it is", async ({ page }) => {
      await boot(page);
      for (const [text, row] of [
        ["a380", "Emirates · Airbus A380 861 · A6-EUV"],
        ["Emirates", "Emirates · Airbus A380 861 · A6-EUV"],
        ["SE-ROA", "SAS · Airbus A320 251N"],
        ["BA784", "British Airways"],
      ]) {
        await field(page).fill(text);
        await expect(suggestions(page)).toHaveCount(1);
        await expect(suggestions(page).locator(".flight-search-airports")).toHaveText(row);
        if (text === "SE-ROA") await expect(suggestions(page).locator(".flight-search-icao")).toHaveText("SE-ROA"); // no route: its place
      }
      await suggestions(page).click();
      await expect(page.locator(".details-panel")).toBeVisible();
    });

    test("when nothing live matches, the list says so, and points at the schedule only for a flight number", async ({ page }) => {
      await boot(page);
      await field(page).fill("SK9999");
      await expect(list(page)).toHaveText("No live flight matches. Press Search to look in the schedule.");
      await expect(suggestions(page)).toHaveCount(0);
      await expect(page.getByRole("status").filter({ hasText: "No live flight matches" })).toHaveCount(1); // read out too
      await field(page).fill("Concorde");
      await expect(list(page)).toHaveText(`No live flight matches. ${KNOWN_ONLY}`);
      await field(page).fill("A350"); // a type, or flight 50 of A3
      await expect(list(page)).toHaveText(`No live flight matches. ${KNOWN_ONLY} Press Search to look in the schedule.`);
      await field(page).press("Escape");
      await expect(list(page)).toHaveCount(0);
      await expect(field(page)).toBeVisible(); // Escape took the list, not the panel
    });
  });
}

test("a flight whose callsign is padded with zeros stays listed while the rest of its number is typed", async ({ page }) => {
  await boot(page);
  const asked: string[] = [];
  // Answers IB26 and IBE26; the longer texts get no answer, so what is listed is what still matches them.
  await page.route("**/api/flights/search*", (route) => {
    const q = new URL(route.request().url()).searchParams.get("q") ?? "";
    asked.push(q);
    if (q.endsWith("26")) return route.fulfill({ json: [plane("3484d3", "IBE0265", { operator: "Iberia" })] });
  });
  for (const [start, whole] of [["IB26", "IB265"], ["IBE26", "IBE265"]]) {
    await field(page).fill(start);
    await expect(suggestions(page)).toHaveCount(1);
    await field(page).fill(whole);
    await expect.poll(() => asked).toContain(whole);
    await expect(suggestions(page), whole).toHaveCount(1);
    await field(page).fill("");
    await expect(suggestions(page)).toHaveCount(0);
  }
});

test("Search lists the planes with their type and registration, and asks the schedule only about flight numbers", async ({ page }) => {
  const scheduleSearches = await boot(page);
  const hit = page.locator(".flight-search-hit");
  await field(page).fill("Emirates");
  await field(page).press("Enter");
  await expect(hit.locator(".flight-search-detail")).toHaveText("In the air now · Airbus A380 861 · A6-EUV");
  await field(page).fill("SE-ROA");
  await field(page).press("Enter");
  await expect(hit.locator(".flight-search-detail")).toHaveText("On the ground · Airbus A320 251N · SE-ROA");
  await field(page).fill("Concorde");
  await field(page).press("Enter");
  await expect(message(page)).toHaveText(`No matching flights. ${KNOWN_ONLY}`);
  expect(scheduleSearches).toEqual([]);
  await field(page).fill("ba 784");
  await field(page).press("Enter");
  await expect.poll(() => scheduleSearches).toEqual(["ba 784"]);
  await field(page).fill("SK9999");
  await field(page).press("Enter");
  await expect(message(page)).toHaveText("No matching flights"); // surely a flight number: nothing to explain
});

test("only a search for a type or a registration says that those aren't known for every plane", async ({ page }) => {
  await boot(page);
  for (const text of ["A388", "737-900ER", "AT72", "Boeing 757", "jumbo jet", "9V-SKU", "N423AS"]) {
    await field(page).fill(text);
    await expect(list(page), text).toContainText(`No live flight matches. ${KNOWN_ONLY}`);
  }
  for (const text of ["Lufthansa", "U2 8001", "A3 80", "KLM", "Maxair"]) {
    await field(page).fill(text);
    await expect(list(page), text).toContainText("No live flight matches");
    await expect(list(page), text).not.toContainText(KNOWN_ONLY);
  }
});

test("a search that failed is not called an empty one", async ({ page }) => {
  await boot(page);
  let asked = 0;
  await page.route("**/api/flights/search*", (route) => {
    asked++;
    return route.fulfill({ status: 500, json: null });
  });
  await field(page).fill("A380");
  await expect.poll(() => asked).toBe(1);
  await page.waitForTimeout(300); // nothing is to appear
  await expect(list(page)).toHaveCount(0);
});
