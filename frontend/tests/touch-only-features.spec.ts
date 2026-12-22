import { expect, test, type Page } from "@playwright/test";
import { LIVE_FIXTURE, mockFlightApi, waitForMapReady } from "./helpers";

// Features for a handheld (ui/touchDevice.ts): "Point at a plane", the install
// banner and "Tap" wording follow the primary pointer, not the window's size.

const live = LIVE_FIXTURE.find((p) => p.icao24 === "4aad15")!;

async function boot(page: Page): Promise<void> {
  await page.addInitScript((icao24) => {
    localStorage.setItem("flighttracker:favoriteAircraft", JSON.stringify([{ icao24, registration: null, callsign: "WZZ1" }]));
  }, live.icao24);
  await mockFlightApi(page);
  await page.goto("/");
  await waitForMapReady(page, 60_000);
  await page.locator(".boot-screen").waitFor({ state: "detached", timeout: 20_000 });
  // "Point at a plane" mounts in the same pass as the search panel, so once
  // the panel is in the DOM its button is there or never will be.
  await expect(page.locator(".flight-search-panel")).toBeAttached();
}

/** Fires what Chrome fires when the app is installable (see pwa.spec.ts). */
async function offerInstall(page: Page): Promise<{ defaultPrevented: boolean }> {
  return page.evaluate(() => {
    const event = Object.assign(new Event("beforeinstallprompt", { cancelable: true }), {
      prompt: () => Promise.resolve(),
      userChoice: Promise.resolve({ outcome: "dismissed", platform: "web" }),
    });
    window.dispatchEvent(event);
    return { defaultPrevented: event.defaultPrevented };
  });
}

const DESKTOPS = [
  { name: "1280x800", viewport: { width: 1280, height: 800 } },
  { name: "a 390px-wide window", viewport: { width: 390, height: 800 } },
];

for (const d of DESKTOPS) {
  test.describe(`desktop, ${d.name}`, () => {
    test.use({ viewport: d.viewport, hasTouch: false, isMobile: false });

    test("has no Point at a plane button and no install banner, and says Click", async ({ page }) => {
      await boot(page);
      await expect(page.locator(".point-pick-button")).toHaveCount(0);
      await expect(page.locator(".flight-search-pick")).toBeHidden(); // no empty gap

      // The browser keeps its own install button: the event is left alone.
      expect((await offerInstall(page)).defaultPrevented).toBe(false);
      await expect(page.locator(".install-banner")).toHaveCount(0);

      // Narrow windows get the drawers, wide ones the cards.
      await page.locator(d.viewport.width > 768 ? ".favorites-panel-toggle" : ".favorites-panel-fab").click();
      await expect(page.locator(".favorites-panel-hint")).toHaveText("Click a live favorite to jump to it.");
    });
  });
}

const PHONES = [
  { name: "portrait", viewport: { width: 390, height: 844 } },
  { name: "landscape", viewport: { width: 844, height: 390 } },
];

for (const p of PHONES) {
  test.describe(`phone, ${p.name}`, () => {
    test.use({ viewport: p.viewport, hasTouch: true, isMobile: true });

    test("has Point at a plane and the install banner, and says Tap", async ({ page }) => {
      await boot(page);
      await page.locator(".flight-search-fab").click();
      await expect(page.getByRole("button", { name: "Point at a plane" })).toBeVisible();
      await page.locator(".flight-search-panel-close").click();

      expect((await offerInstall(page)).defaultPrevented).toBe(true);
      await expect(page.locator(".install-banner")).toBeVisible();

      await page.locator(".favorites-panel-fab").click();
      await expect(page.locator(".favorites-panel-hint")).toHaveText("Tap a live favorite to jump to it.");
    });
  });
}
