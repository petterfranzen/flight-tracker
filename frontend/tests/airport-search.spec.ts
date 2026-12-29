import { expect, test } from "@playwright/test";
import { LIVE_FIXTURE, mockFlightApi, waitForMapReady } from "./helpers";

// Covers the regression this guards against: the airport search
// used to have two inputs (origin, destination) before they were merged
// into one field matching either side of a route (see FlightController's
// searchByAirport). Kept to the two journeys that actually matter — the
// panel has one input, and searching+selecting through it works — rather
// than re-testing FlightController's own match ranking here (that's
// FlightControllerTest's job), per this repo's "basic journeys only" rule
// for UI tests.

/** Results whose airport names wrap, so the list has to scroll. */
function longResults(count: number) {
  return Array.from({ length: count }, (_, i) => ({
    ...LIVE_FIXTURE[0], icao24: `4aad1${i}`, callsign: `SAS10${i}`,
    originAirport: "ESSA", originAirportIata: "ARN", originAirportName: "Stockholm Arlanda Airport",
    destinationAirport: "LFPG", destinationAirportIata: "CDG", destinationAirportName: "Charles de Gaulle International Airport",
  }));
}

/** How much of a row is cut off by whatever scrolls around it, or by the window. */
function hiddenPx(row: Element): number {
  const box = row.getBoundingClientRect();
  let top = 0;
  let bottom = window.innerHeight;
  for (let el = row.parentElement; el; el = el.parentElement) {
    if (getComputedStyle(el).overflowY === "visible") continue;
    const clip = el.getBoundingClientRect();
    top = Math.max(top, clip.top);
    bottom = Math.min(bottom, clip.bottom);
  }
  return Math.max(0, top - box.top, box.bottom - bottom);
}

test.describe("airport search", () => {
  test("the airport box is always there, under the flight-number box: one input, not separate origin/destination fields", async ({ page }) => {
    await mockFlightApi(page);
    await page.goto("/");
    await waitForMapReady(page);

    await expect(page.locator(".flight-search-airport-input")).toHaveCount(1);
    await expect(page.locator(".flight-search-airport-input")).toBeVisible();
    await expect(page.locator(".flight-search-advanced-toggle")).toHaveCount(0); // nothing to expand
    const flightBox = (await page.locator(".flight-search-input").first().boundingBox())!;
    const airportBox = (await page.locator(".flight-search-airport-input").boundingBox())!;
    expect(airportBox.y).toBeGreaterThan(flightBox.y + flightBox.height - 1);
  });

  test("searching by airport and selecting a result shows that aircraft's dossier", async ({ page }) => {
    await mockFlightApi(page);
    await page.goto("/");
    await waitForMapReady(page);

    const target = LIVE_FIXTURE.find((p) => p.icao24 === "4aad15")!;

    await page.route("**/api/flights/search*", (route) =>
      route.fulfill({
        json: [
          { ...target, originAirport: "ESSA", originAirportIata: "ARN", originAirportName: "Stockholm Arlanda Airport", destinationAirport: "EGLL", destinationAirportIata: "LHR", destinationAirportName: "London Heathrow" },
          { ...target, icao24: "4aad16", callsign: "NOROUTE1", originAirport: null, originAirportIata: null, originAirportName: null, destinationAirport: null, destinationAirportIata: null, destinationAirportName: null },
        ],
      }),
    );
    await page.locator(".flight-search-airport-input").fill("Arlanda");

    const result = page.locator(".flight-search-option", { hasText: target.callsign! });
    await result.waitFor({ timeout: 5_000 });
    await expect(result).toContainText("ARN → LHR");
    await expect(result).toContainText("Stockholm Arlanda → London Heathrow");
    await expect(page.locator(".flight-search-option", { hasText: "NOROUTE1" })).toContainText("4AAD16"); // no route known: the address, as before
    await result.click();

    await expect(page.getByText(`ICAO24 ${target.icao24.toUpperCase()}`)).toBeVisible();
  });

  for (const viewport of [{ width: 1280, height: 800 }, { width: 360, height: 640 }]) {
    test(`the arrow keys keep the picked result in view at ${viewport.width}x${viewport.height}, wherever the pointer rests`, async ({ page }) => {
      await page.setViewportSize(viewport);
      await mockFlightApi(page);
      await page.goto("/");
      await waitForMapReady(page);
      await page.route("**/api/flights/search*", (route) => route.fulfill({ json: longResults(8) }));
      if (viewport.width < 769) await page.locator(".flight-search-fab").click();
      const input = page.locator(".flight-search-airport-input");
      await input.fill("Arlanda");
      const rows = page.locator("#flight-search-route-listbox [role=option]");
      await expect(rows).toHaveCount(8);
      await rows.nth(1).hover();
      await expect(rows.nth(1)).toHaveAttribute("aria-selected", "true");

      // Down to the last row, round to the first, and back up to the last.
      for (const [key, picked] of [...[2, 3, 4, 5, 6, 7, 0].map((i) => ["ArrowDown", i] as const), ["ArrowUp", 7] as const]) {
        await input.press(key);
        await expect(rows.nth(picked)).toHaveAttribute("aria-selected", "true");
        await expect(input).toHaveAttribute("aria-activedescendant", (await rows.nth(picked).getAttribute("id"))!);
        await expect.poll(() => rows.nth(picked).evaluate(hiddenPx)).toBeLessThanOrEqual(1);
      }
      await input.press("Enter");
      await expect(page.getByText("ICAO24 4AAD17")).toBeAttached(); // a phone opens the sheet collapsed
    });
  }
});
