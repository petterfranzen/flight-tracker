import { expect, test, type BrowserContext, type Page } from "@playwright/test";
import { clickLocate, locateToastText, mapCentre, mockFlightApi, renderedUserLocation, waitForMapReady } from "./helpers";

/**
 * "Go to my location" (section9-hq#263): the control-stack button asks the
 * browser for the position, flies the map there (app zoom ~8) and marks it
 * with a GL dot — read through the adapter (renderedUserLocation/mapCentre),
 * never a DOM selector, like the plane and airport specs.
 *
 * The opening view is Stockholm, so a centre on Madrid can only come from the
 * button.
 */
test.describe.configure({ timeout: 120_000 });

const PHONE = { width: 390, height: 844 };
const MADRID = { latitude: 40.4168, longitude: -3.7038 };

test("the button centres the map on the mocked position and draws the dot", async ({ page, context }) => {
  await context.setGeolocation(MADRID);
  await page.setViewportSize(PHONE);
  await mockFlightApi(page);
  await page.goto("/");
  await waitForMapReady(page, 60_000);
  // Granted only now: with location already allowed at start, the opening
  // view itself would open on the position (map/openingView.ts coarseFix).
  await context.grantPermissions(["geolocation"]);

  // Sanity: nothing drew a dot before the tap, and the opening view (the
  // fixed default centre) is nowhere near the mocked position.
  expect(await renderedUserLocation(page)).toBeNull();
  expect(Math.abs((await mapCentre(page)).lat - MADRID.latitude)).toBeGreaterThan(10);

  await clickLocate(page);

  // The camera lands on the position at a regional zoom, not down in an empty map, and the dot is
  // on screen there.
  await expect.poll(async () => (await mapCentre(page)).lat, { timeout: 60_000, message: "map centred on the user" }).toBeCloseTo(MADRID.latitude, 1);
  const centre = await mapCentre(page);
  expect(centre.lon).toBeCloseTo(MADRID.longitude, 1);
  expect(centre.zoom).toBeGreaterThanOrEqual(7.5);
  expect(centre.zoom).toBeLessThanOrEqual(8.5);

  const dot = await renderedUserLocation(page);
  expect(dot, "the you-are-here dot is drawn").not.toBeNull();
  expect(dot!.lat).toBeCloseTo(MADRID.latitude, 3);
  expect(dot!.lon).toBeCloseTo(MADRID.longitude, 3);
  expect(dot!.x).toBeGreaterThan(0);
  expect(dot!.x).toBeLessThan(PHONE.width);

  // The house rules for the control itself: a 44px tap target with an
  // accessible name (it is an icon-only button on a phone).
  const button = page.locator(".map-locate-button");
  const box = (await button.boundingBox())!;
  expect(box.width).toBeGreaterThanOrEqual(44);
  expect(box.height).toBeGreaterThanOrEqual(44);
  await expect(button).toHaveAttribute("aria-label", /location/i);
});

test("a denied permission shows a polite toast and nothing throws", async ({ page, context }) => {
  await context.clearPermissions();
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(String(e)));
  await page.setViewportSize(PHONE);
  await mockFlightApi(page);
  await page.goto("/");
  await waitForMapReady(page, 60_000);

  expect(await locateToastText(page)).toBeNull();
  await clickLocate(page);

  await expect.poll(async () => locateToastText(page), { timeout: 30_000, message: "locate toast" }).toMatch(/permission/i);
  // Nothing was drawn and the map never moved, and no exception escaped.
  expect(await renderedUserLocation(page)).toBeNull();
  expect(Math.abs((await mapCentre(page)).lat - MADRID.latitude)).toBeGreaterThan(10);
  expect(errors).toEqual([]);
  // A denial is final: the control settles into a disabled error state rather
  // than prompting again.
  await expect(page.locator(".map-locate-button")).toBeDisabled();
});

/** Opens the app and follows the position; returns the watch, to be driven by hand. */
async function startFollowing(page: Page, context: BrowserContext) {
  await context.setGeolocation(MADRID);
  // The watch is driven by hand: a browser can't be told to lose its fix.
  await page.addInitScript(() => {
    navigator.geolocation.watchPosition = (ok, fail) => {
      Object.assign(window, {
        __fix: (latitude: number, longitude: number) => ok({ coords: { latitude, longitude } } as GeolocationPosition),
        __fail: (code: number) => fail?.({ code, message: "", PERMISSION_DENIED: 1, POSITION_UNAVAILABLE: 2, TIMEOUT: 3 }),
      });
      return 1;
    };
  });
  await page.setViewportSize(PHONE);
  await mockFlightApi(page);
  await page.goto("/");
  await waitForMapReady(page, 60_000);
  await context.grantPermissions(["geolocation"]);
  const button = page.locator(".map-locate-button");
  await clickLocate(page);
  await expect(button).toHaveAccessibleName("Follow my location");
  await clickLocate(page);
  await expect(button).toHaveAccessibleName("Stop following my location");
  return {
    button,
    fail: (code: number) => page.evaluate((c) => (window as unknown as { __fail(code: number): void }).__fail(c), code),
    fix: (lat: number, lon: number) => page.evaluate(([la, lo]) => (window as unknown as { __fix(lat: number, lon: number): void }).__fix(la, lo), [lat, lon]),
  };
}

test("following survives a lost position", async ({ page, context }) => {
  const { button, fail, fix } = await startFollowing(page, context);
  await fail(2);
  await expect(button).toHaveAccessibleName("Stop following my location");
  await fix(41.4, 2.2);
  await expect.poll(async () => (await mapCentre(page)).lat, { timeout: 60_000 }).toBeCloseTo(41.4, 1);
});

test("a permission withdrawn while following is said, and the next tap asks again", async ({ page, context }) => {
  const { button, fail } = await startFollowing(page, context);
  await fail(1);
  await expect(page.locator(".locate-toast")).toContainText("permission was denied");
  await expect(button).toHaveAccessibleName("My location unavailable");
  await expect.poll(() => renderedUserLocation(page), { message: "the dot is gone" }).toBeNull();

  // Given back: one tap finds the position again, the next follows it.
  await clickLocate(page);
  await expect(button).toHaveAccessibleName("Follow my location");
  await expect.poll(async () => (await renderedUserLocation(page))?.old, { timeout: 30_000 }).toBe(false);

  // Withdrawn for good: the tap settles into the denied state.
  await clickLocate(page);
  await expect(button).toHaveAccessibleName("Stop following my location");
  await fail(1);
  await expect(button).toHaveAccessibleName("My location unavailable");
  await page.evaluate(() => {
    navigator.geolocation.getCurrentPosition = (_ok, fail) => fail?.({ code: 1, message: "", PERMISSION_DENIED: 1, POSITION_UNAVAILABLE: 2, TIMEOUT: 3 });
  });
  await clickLocate(page);
  await expect(button).toBeDisabled();
});

test("after a long loss the dot is drawn as old, until the next position", async ({ page, context }) => {
  await page.clock.install();
  const { button, fail, fix } = await startFollowing(page, context);
  const old = async () => (await renderedUserLocation(page))?.old;
  await expect.poll(old, { timeout: 30_000 }).toBe(false);

  // No news is not a loss: a phone that lies still may report nothing.
  await page.clock.fastForward(60_000);
  expect(await old()).toBe(false);

  await fail(2);
  expect(await old()).toBe(false);
  await page.clock.fastForward(30_000);
  await expect.poll(old, { timeout: 30_000 }).toBe(true);
  await expect(page.locator(".locate-toast")).toContainText("not updating");
  await expect(button).toHaveAccessibleName("Stop following my location");

  await fix(MADRID.latitude + 0.01, MADRID.longitude);
  await expect.poll(old, { timeout: 30_000 }).toBe(false);
});
