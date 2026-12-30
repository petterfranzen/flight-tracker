import { expect, test, type Page } from "@playwright/test";
import {
  clickAirport, clockAtFixtures, freezeClock, LIVE_FIXTURE, mockFlightApi, mockSignIn, planeTarget, renderedAirports, setMapView, settledBox, waitForMapReady, waitForPlanes,
} from "./helpers";

/**
 * Fixes from a mobile usability check: the collapsed sheet names the route,
 * the boot screen stops catching taps once the map is ready, and Back closes
 * what lies on top (drawer, dialog, panel) instead of leaving the app. (Locate's zoom: locate.spec.ts.)
 */

const PHONE = { width: 390, height: 844 };
const DESKTOP = { width: 1280, height: 800 };
const target = LIVE_FIXTURE.find((p) => p.icao24 === "4aad15")!;
const BEFORE = "/before-the-app";

async function mockDossier(page: Page, destination: string | null): Promise<void> {
  await page.route(`**/api/aircraft/${target.icao24}*`, (route) =>
    route.fulfill({
      json: {
        icao24: target.icao24,
        registration: "TC-RSC",
        model: null,
        operator: null,
        originAirport: "LEAL",
        originAirportName: "Alicante-Elche",
        originAirportIata: "ALC",
        destinationAirport: destination && "ESSA",
        destinationAirportName: destination && "Stockholm Arlanda",
        destinationAirportIata: destination,
        flightMinutes: null,
        etaMinutes: null,
        cruisingAltitudeM: null,
        flightPhase: null,
        staleExplanation: null,
        legStartAt: null,
      },
    }),
  );
}

/** Opens the app over the test aircraft, with a page of its own before it in the history. */
async function open(page: Page, size: { width: number; height: number }, destination: string | null = "ARN"): Promise<void> {
  await page.setViewportSize(size);
  await mockFlightApi(page);
  await mockSignIn(page); // the Favourites drawer needs an account
  await mockDossier(page, destination);
  await page.route(`**${BEFORE}`, (route) => route.fulfill({ contentType: "text/html", body: "<title>before</title>" }));
  await page.goto(BEFORE);
  await page.goto("/");
  await waitForMapReady(page);
  await setMapView(page, target.latitude, target.longitude, 11);
  await waitForPlanes(page);
}

const panel = (page: Page) => page.locator(".details-panel");
const title = (page: Page) => page.locator(".details-panel-title");
const route = (page: Page) => page.locator(".details-panel-route");
/** How many open layers (panel, drawer, dialog) the current history entry stands for. */
const layersOnEntry = (page: Page) => page.evaluate(() => (history.state as { openLayers?: number } | null)?.openLayers ?? 0);
const onPanelEntry = async (page: Page) => (await layersOnEntry(page)) > 0;
const drawer = (page: Page) => page.locator(".favorites-panel-body--open");

async function select(page: Page): Promise<void> {
  await expect(() => planeTarget(page, target.icao24).click()).toPass({ timeout: 10_000 });
  await expect(title(page)).toHaveText(target.callsign!);
}

/** Back from here leaves the app: no step is left over from a closed panel. */
async function expectBackLeaves(page: Page): Promise<void> {
  await expect.poll(() => onPanelEntry(page)).toBe(false);
  await page.goBack();
  await expect(page).toHaveURL(new RegExp(`${BEFORE}$`));
}

test.describe("route in the collapsed sheet", () => {
  test("a phone shows it collapsed; expanded, the fields take over", async ({ page }) => {
    await open(page, PHONE);
    await select(page);
    await expect(route(page)).toBeVisible();
    await expect(route(page)).toContainText("ALC → ARN");
    await expect(page.locator(".details-panel-fields")).toBeHidden();
    const box = await settledBox(panel(page));
    expect(box.height, "still a short peek").toBeLessThanOrEqual(PHONE.height * 0.22);
    await page.screenshot({ path: test.info().outputPath("phone-collapsed.png") });

    await page.locator(".details-panel-expand-toggle").click();
    await expect(page.locator(".details-panel-fields")).toBeVisible();
    await expect(route(page)).toBeHidden();
    await settledBox(panel(page));
    await page.screenshot({ path: test.info().outputPath("phone-expanded.png") });
  });

  test("a route with one end unknown isn't shown", async ({ page }) => {
    await open(page, PHONE, null);
    await select(page);
    // The dossier is in (its registration is drawn), so the route had its chance.
    await expect(page.locator(".details-panel-field", { hasText: "Registration" })).toContainText("TC-RSC");
    await expect(route(page)).toHaveCount(0);
  });

  test("the desktop card shows only the fields", async ({ page }) => {
    await open(page, DESKTOP);
    await select(page);
    await expect(page.locator(".details-panel-field", { hasText: "Destination" })).toBeVisible();
    await expect(route(page)).toBeHidden();
    await page.screenshot({ path: test.info().outputPath("desktop.png") });
  });
});

test("the boot screen stops catching taps as soon as the map is ready", async ({ page }) => {
  await page.setViewportSize(PHONE);
  await mockFlightApi(page);
  // The page's clock moves only in the small steps below, with real time in
  // between for the mocked data and tiles to land. So the page time used is
  // the boot screen's own waiting, not the machine's: it once held a ready
  // map for 2.6 s.
  await freezeClock(page);
  await page.goto("/");
  await page.waitForSelector(".boot-screen");
  const topmostIsBoot = () =>
    page.evaluate(() => !!document.elementFromPoint(innerWidth / 2, innerHeight / 2)?.closest(".boot-screen"));
  expect(await topmostIsBoot(), "covers the map while it loads").toBe(true);

  let pageMs = 0;
  while (pageMs < 2_000 && (await topmostIsBoot())) {
    await page.clock.runFor(20);
    pageMs += 20;
    await page.waitForTimeout(50);
  }
  expect(await topmostIsBoot(), `taps still caught after ${pageMs} ms of page time`).toBe(false);
  // Through to the map while the fade is still playing, not after it.
  await expect(page.locator(".boot-screen--hidden")).toHaveCount(1);
});

test.describe("Back and the open panel", () => {
  test("Back closes the panel and stays in the app; the next Back leaves", async ({ page }) => {
    await open(page, PHONE);
    await select(page);
    await expect.poll(() => onPanelEntry(page)).toBe(true);

    await page.goBack();
    await expect(panel(page)).toHaveCount(0);
    await expect(page.locator(".map-container")).toBeVisible();
    await expectBackLeaves(page);
  });

  for (const [how, close] of [
    ["the ✕", (page: Page) => page.locator(".details-panel-close-x").click()],
    ["Escape", (page: Page) => page.keyboard.press("Escape")],
  ] as const) {
    test(`closing with ${how} leaves no extra step, however often`, async ({ page }) => {
      await open(page, PHONE);
      for (let i = 0; i < 2; i++) {
        await select(page);
        await expect.poll(() => onPanelEntry(page)).toBe(true);
        await close(page);
        await expect(panel(page)).toHaveCount(0);
        await expect.poll(() => onPanelEntry(page)).toBe(false);
      }
      await expectBackLeaves(page);
    });
  }

  test("going from an aircraft to an airport is still one step", async ({ page }) => {
    await open(page, DESKTOP);
    await select(page);
    await expect.poll(() => onPanelEntry(page)).toBe(true);
    const steps = await page.evaluate(() => history.length);

    await setMapView(page, 59.65, 17.92, 9);
    await expect.poll(async () => (await renderedAirports(page)).some((a) => a.code === "ARN")).toBe(true);
    await expect(async () => {
      await clickAirport(page, "ARN");
      await expect(page.locator(".details-panel-eyebrow")).toHaveText(/airport/i, { timeout: 1_000 });
    }).toPass({ timeout: 10_000 });
    expect(await page.evaluate(() => history.length)).toBe(steps);

    await page.goBack();
    await expect(panel(page)).toHaveCount(0);
    await expectBackLeaves(page);
  });

  test("a reload with the panel open, and Forward after Back, leave no dead step", async ({ page }) => {
    await clockAtFixtures(page); // the reload opens the flight only while it can still be the same one
    await open(page, PHONE);
    await select(page);
    await expect.poll(() => onPanelEntry(page)).toBe(true);
    const steps = await page.evaluate(() => history.length);
    await page.reload();
    await waitForMapReady(page);
    // The address names the flight, so the reload opens it again, on one step as before.
    await expect(title(page)).toHaveText(target.callsign!);
    await expect.poll(() => layersOnEntry(page)).toBe(1);
    expect(await page.evaluate(() => history.length)).toBe(steps);

    await page.goBack();
    await expect(panel(page)).toHaveCount(0);
    await expect.poll(() => onPanelEntry(page)).toBe(false);

    // Forward reaches the closed panel's entry, which steps back out of itself.
    await page.evaluate(() => history.forward());
    await page.waitForTimeout(500); // nothing to wait for: it must end where it began
    expect(await onPanelEntry(page)).toBe(false);
    await expect(panel(page)).toHaveCount(0);
    await expectBackLeaves(page);
  });

  test("Back closes the Favorites drawer over the panel first, then the panel", async ({ page }) => {
    await open(page, PHONE);
    await select(page);
    await page.locator(".favorites-panel-fab").click();
    await expect(drawer(page)).toBeVisible();
    await expect.poll(() => layersOnEntry(page)).toBe(2);

    await page.goBack();
    await expect(drawer(page)).toHaveCount(0);
    await expect(title(page)).toHaveText(target.callsign!);
    await expect.poll(() => layersOnEntry(page)).toBe(1);

    await page.goBack();
    await expect(panel(page)).toHaveCount(0);
    await expectBackLeaves(page);
  });

  test("Back closes the resume dialog over the panel first, then the panel", async ({ page }) => {
    await page.clock.install();
    await open(page, PHONE);
    await select(page);
    await page.locator(".favorites-panel-fab").click();
    await expect(drawer(page)).toBeVisible();
    await page.clock.fastForward(310_000); // the watch window runs out
    const dialog = page.locator(".resume-dialog");
    await expect(dialog).toBeVisible();
    await expect.poll(() => layersOnEntry(page)).toBe(3);

    await page.goBack();
    await expect(dialog).toHaveCount(0);
    await expect(drawer(page)).toBeVisible();

    await page.goBack();
    await expect(drawer(page)).toHaveCount(0);
    await expect(title(page)).toHaveText(target.callsign!);

    await page.goBack();
    await expect(panel(page)).toHaveCount(0);
    await expectBackLeaves(page);
  });

  test("a drawer on its own is one step, and closing it by hand leaves none", async ({ page }) => {
    await open(page, PHONE);
    await page.locator(".favorites-panel-fab").click();
    await expect.poll(() => layersOnEntry(page)).toBe(1);
    await page.goBack();
    await expect(drawer(page)).toHaveCount(0);

    await page.locator(".favorites-panel-fab").click();
    await expect.poll(() => layersOnEntry(page)).toBe(1);
    await page.keyboard.press("Escape");
    await expect(drawer(page)).toHaveCount(0);
    await expectBackLeaves(page);
  });

  test("Escape closes only the dialog when it lies over a drawer", async ({ page }) => {
    await page.clock.install();
    await open(page, PHONE);
    await page.locator(".favorites-panel-fab").click();
    await page.clock.fastForward(310_000);
    await expect(page.locator(".resume-dialog")).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(page.locator(".resume-dialog")).toHaveCount(0);
    await expect(drawer(page)).toBeVisible();
  });
});
