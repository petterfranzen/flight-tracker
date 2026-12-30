import { expect, test, type Page } from "@playwright/test";
import { clockAtFixtures, findMarkerNear, LIVE_FIXTURE, mockFlightApi, mockSignIn, planeTarget, searchFlight, setMapView, settledBox, waitForMapReady, waitForPlanes } from "./helpers";

/** Clicks 4aad15 itself once it is drawn (it can drop out for a moment after a view change). */
async function selectDrawn(page: Page, icao24: string): Promise<void> {
  await expect(() => planeTarget(page, icao24).click()).toPass({ timeout: 10_000 });
}

// Verifies the mobile hide-by-default/reveal-on-demand treatment (see
// MOBILE_BREAKPOINT_PX in FlightMap.tsx) without disturbing desktop: every
// assertion here about desktop is "unchanged from before", every assertion
// about mobile is "the new collapsed/overlay/bottom-sheet behavior".

const MOBILE_VIEWPORT = { width: 390, height: 844 };
const DESKTOP_VIEWPORT = { width: 1440, height: 900 };
// section9-hq#420: a phone in landscape is wider than the 768px breakpoint but
// has no room for the desktop chrome; the compact layout must key off height too.
const LANDSCAPE_PHONE = { width: 844, height: 390 };
const SHORT_PHONE = { width: 375, height: 667 };

test.describe("mobile layout", () => {
  test("header hides, search collapses to a FAB, and the FAB opens the anchored panel", async ({ page }) => {
    await page.setViewportSize(MOBILE_VIEWPORT);
    await mockFlightApi(page);
    await page.goto("/");
    await waitForMapReady(page);

    await expect(page.locator(".app-header")).toBeHidden();

    const fab = page.locator(".flight-search-fab");
    await expect(fab).toBeVisible();
    // The actual search input must not be interactable while collapsed —
    // a hidden-but-present input someone could still tab into would be a
    // real regression, not just a cosmetic one.
    await expect(page.locator(".flight-search-input").first()).toBeHidden();

    await fab.click();
    await expect(page.locator(".flight-search-panel")).toHaveClass(/flight-search-panel--open/);
    await expect(page.locator(".flight-search-input").first()).toBeVisible();
    // Beside the stack, not a full-screen sheet: the button stays visible and
    // in place while the panel is open (section9-hq#264).
    await expect(fab).toBeVisible();
    const panelBox = await settledBox(page.locator(".flight-search-panel"));
    expect(panelBox.width).toBeLessThan(MOBILE_VIEWPORT.width * 0.85);

    await page.locator(".flight-search-panel-close").click();
    await expect(page.locator(".flight-search-panel")).not.toHaveClass(/flight-search-panel--open/);
    await expect(fab).toBeVisible();

    await page.screenshot({ path: "/tmp/mobile-layout-collapsed.png" });
    await fab.click();
    await page.screenshot({ path: "/tmp/mobile-layout-search-open.png" });
  });

  test("text inputs are >= 16px so iOS Safari does not zoom on focus, and pinch-zoom stays enabled", async ({ page }) => {
    await page.setViewportSize(MOBILE_VIEWPORT);
    await mockFlightApi(page);
    await page.goto("/");
    await waitForMapReady(page);

    // Blocking zoom via the viewport meta would "fix" this at the cost of accessibility.
    const viewport = await page.locator('meta[name="viewport"]').getAttribute("content");
    expect(viewport).not.toBeNull();
    expect(viewport).not.toMatch(/maximum-scale/i);
    expect(viewport).not.toMatch(/user-scalable\s*=\s*(no|0)/i);

    await page.locator(".flight-search-fab").click();
    await expect(page.locator(".flight-search-airport-input")).toBeVisible();

    const sizes = await page.evaluate(() =>
      Array.from(document.querySelectorAll<HTMLElement>("input, textarea, select"))
        .filter((el) => el.getClientRects().length > 0 && getComputedStyle(el).visibility !== "hidden")
        .map((el) => ({ cls: el.className, size: parseFloat(getComputedStyle(el).fontSize) })),
    );
    expect(sizes.length).toBeGreaterThanOrEqual(2);
    for (const { cls, size } of sizes) {
      expect(size, `font-size of input "${cls}"`).toBeGreaterThanOrEqual(16);
    }
  });

  test("selecting a favorite closes the favorites drawer, and the sheet's expand arrow sits at its top", async ({ page }) => {
    await page.setViewportSize(MOBILE_VIEWPORT);
    await mockFlightApi(page);
    await mockSignIn(page);
    await page.goto("/");
    await waitForMapReady(page);

    const target = LIVE_FIXTURE.find((p) => p.icao24 === "4aad15")!;
    await setMapView(page, target.latitude, target.longitude, 11);
    await waitForPlanes(page);
    await selectDrawn(page, target.icao24);
    await page.getByText(`ICAO24 ${target.icao24.toUpperCase()}`).waitFor({ state: "attached", timeout: 2_000 });
    // The favourite buttons live in the expanded sheet; the collapsed one is a short peek.
    await page.locator(".details-panel-expand-toggle").click();
    await page.getByRole("button", { name: "Favorite this aircraft", exact: true }).click();
    await page.locator(".details-panel-close-x").click();
    await expect(page.locator(".details-panel")).toHaveCount(0);

    await page.locator(".favorites-panel-fab").click();
    const body = page.locator(".favorites-panel-body");
    await expect(body).toHaveClass(/favorites-panel-body--open/);
    const item = page.locator(".favorites-panel-item", { hasText: target.callsign! });
    await expect(item.locator(".favorites-panel-item-status")).toHaveText("live now", { timeout: 5_000 });
    await item.locator(".favorites-panel-item-select").click();

    // Drawer closes by itself so the selected plane is visible.
    await expect(body).not.toHaveClass(/favorites-panel-body--open/);
    await expect(page.locator(".details-panel")).toBeVisible();

    // Expand arrow is at the top of the sheet, above the heading.
    // Read all three rects in one evaluate: the panel is rebuilt on position
    // updates, so separate locator lookups can land on a detached node.
    await expect(page.locator(".details-panel h2")).toBeVisible();
    const rects = await page.evaluate(() => {
      const r = (sel: string) => document.querySelector(sel)!.getBoundingClientRect();
      const panel = r(".details-panel");
      const toggle = r(".details-panel-expand-toggle");
      const heading = r(".details-panel h2");
      return { toggleTop: toggle.top - panel.top, toggleBottom: toggle.bottom, headingTop: heading.top };
    });
    expect(rects.toggleTop).toBeLessThan(10);
    expect(rects.toggleBottom).toBeLessThanOrEqual(rects.headingTop + 1);
  });

  test("sheet sizing tracks the visible viewport (dvh) and the expand arrow is a real touch target", async ({ page }) => {
    await page.setViewportSize(MOBILE_VIEWPORT);
    await mockFlightApi(page);
    await page.goto("/");
    await waitForMapReady(page);

    // Chromium's dvh equals vh, so this can't be observed by measuring: on iOS
    // Safari 100vh is the viewport with toolbars collapsed, which pushes the
    // bottom of the sheet under the toolbar. Guard the rules themselves.
    const usesDvh = await page.evaluate(() => {
      const found = new Set<string>();
      const walk = (rules: CSSRuleList) => {
        for (const rule of Array.from(rules)) {
          if (rule instanceof CSSStyleRule && /dvh/.test(rule.style.cssText)) found.add(rule.selectorText);
          else if ("cssRules" in rule) walk((rule as CSSGroupingRule).cssRules);
        }
      };
      for (const sheet of Array.from(document.styleSheets)) {
        try {
          walk(sheet.cssRules);
        } catch {
          /* cross-origin sheet */
        }
      }
      return Array.from(found);
    });
    expect(usesDvh).toContain(".app-shell");
    expect(usesDvh).toContain(".details-panel");
    expect(usesDvh).toContain(".details-panel--expanded");

    const target = LIVE_FIXTURE.find((p) => p.icao24 === "4aad15")!;
    await setMapView(page, target.latitude, target.longitude, 11);
    await waitForPlanes(page);
    await selectDrawn(page, target.icao24);
    await expect(page.getByText("ICAO24 4AAD15")).toBeAttached({ timeout: 5_000 });
    await expect(page.locator(".details-panel-expand-toggle")).toBeVisible();
    // Polled: the panel re-renders as the selection's data arrives, and a
    // read that lands on a just-replaced element measures 0.
    await expect.poll(() => page.locator(".details-panel-expand-toggle").evaluate((el) => el.getBoundingClientRect().height)).toBeGreaterThanOrEqual(44);
  });

  test("expand arrow points the way the sheet will move, and the expanded sheet shows the whole dossier without scrolling", async ({ page }) => {
    await page.setViewportSize(MOBILE_VIEWPORT);
    await mockFlightApi(page);
    await page.route("**/api/aircraft/4aad15*", (route) =>
      route.fulfill({
        json: {
          icao24: "4aad15",
          registration: "TC-RSC",
          model: "Bombardier Learjet 45 XR",
          operator: "Redstar Aviation",
          originAirport: "LEAL",
          originAirportName: "Alicante-Elche Miguel Hernández Airport",
          originAirportIata: "ALC",
          destinationAirport: "ESSA",
          destinationAirportName: "Stockholm Arlanda Airport",
          destinationAirportIata: "ARN",
          flightMinutes: 135,
          etaMinutes: 20,
          cruisingAltitudeM: 13106,
          flightPhase: "DESCENDING",
          staleExplanation: null,
          legStartAt: null,
        },
      }),
    );
    await page.goto("/");
    await waitForMapReady(page);
    const target = LIVE_FIXTURE.find((p) => p.icao24 === "4aad15")!;
    await setMapView(page, target.latitude, target.longitude, 11);
    await waitForPlanes(page);
    await selectDrawn(page, target.icao24);
    await page.getByText("ICAO24 4AAD15").waitFor({ state: "attached", timeout: 5_000 });
    await expect(page.locator(".details-panel-field", { hasText: "Registration" })).toContainText("TC-RSC", { timeout: 5_000 });

    // Bottom-sheet convention: collapsed shows an up arrow (pull up to expand),
    // expanded shows a down arrow (push down to collapse).
    const toggle = page.locator(".details-panel-expand-toggle");
    await expect(toggle).toHaveText("▲");
    await expect(toggle).toHaveAttribute("aria-label", "Show more");
    await toggle.click();
    await expect(toggle).toHaveText("▼");
    await expect(toggle).toHaveAttribute("aria-label", "Show less");
    await settledBox(page.locator(".details-panel"));

    const m = await page.evaluate(() => {
      const inner = document.querySelector(".details-panel-inner")!;
      const top = (label: string) => {
        const dt = Array.from(document.querySelectorAll(".details-panel-fields dt")).find((e) => e.textContent === label)!;
        return dt.getBoundingClientRect().top;
      };
      return { overflow: inner.scrollHeight - inner.clientHeight, regTop: top("Registration"), typeTop: top("Type"), originTop: top("Origin"), destTop: top("Destination") };
    });
    expect(m.overflow, "expanded sheet needs no scrolling").toBeLessThanOrEqual(1);
    expect(Math.abs(m.regTop - m.typeTop), "Type and Registration share a row").toBeLessThan(2);
    expect(m.destTop, "long Origin/Destination get their own rows").toBeGreaterThan(m.originTop);
  });

  test("map attribution is compact on mobile", async ({ page }) => {
    await page.setViewportSize(MOBILE_VIEWPORT);
    await mockFlightApi(page);
    await page.goto("/");
    await waitForMapReady(page);
    const attribution = page.locator(".maplibregl-ctrl-attrib");
    await expect(attribution).toBeVisible();
    await expect(attribution).not.toContainText("MapLibre"); // the library credit is dropped on phones; the data credits stay
    await expect(attribution).toContainText("OpenStreetMap");
    const fontSize = await attribution.evaluate((el) => parseFloat(getComputedStyle(el).fontSize));
    expect(fontSize).toBeLessThanOrEqual(11); // 11px since #421: 9px was too small to read
    expect((await attribution.boundingBox())!.width).toBeLessThanOrEqual(MOBILE_VIEWPORT.width * 0.6 + 1);
    // #549: each credit once, at most two lines, and clear of the screen edge.
    const text = (await attribution.innerText()).replace(/\s+/g, " ");
    for (const credit of ["OpenFreeMap", "OpenMapTiles", "OpenStreetMap", "Mictronics"]) {
      expect(text.split(credit).length - 1, `${credit} in "${text}"`).toBe(1);
    }
    const box = await attribution.evaluate((el) => el.getBoundingClientRect().toJSON());
    expect(box.height).toBeLessThanOrEqual(30);
    expect(MOBILE_VIEWPORT.height - box.bottom).toBeGreaterThanOrEqual(8);
  });

  /** The aircraft file and its licence, which asks for both. */
  const AIRCRAFT_LINKS = ["https://github.com/Mictronics/aircraft-database", "https://opendatacommons.org/licenses/by/1-0/"];

  // OpenFreeMap's required wording, once and linked, on phone and desktop, with
  // the TileJSON that repeats it and without.
  for (const [name, viewport] of [["phone", MOBILE_VIEWPORT], ["desktop", { width: 1440, height: 900 }]] as const) {
    for (const tileJson of [true, false]) {
      test(`map credit on ${name}, ${tileJson ? "with" : "without"} the TileJSON`, async ({ page }) => {
        await page.setViewportSize(viewport);
        await mockFlightApi(page);
        if (!tileJson) await page.route("https://tiles.openfreemap.org/planet", (r) => r.abort());
        await page.goto("/");
        await waitForMapReady(page);
        const credit = page.locator(".maplibregl-ctrl-attrib-inner");
        const map = "OpenFreeMap © OpenMapTiles Data from OpenStreetMap";
        await expect(credit).toHaveText(name === "desktop" ? `MapLibre | ${map} | Aircraft: Mictronics, ODC-By` : `${map} | Mictronics`);
        for (const href of ["https://openfreemap.org", "https://www.openmaptiles.org/", "https://www.openstreetmap.org/copyright", ...(name === "desktop" ? AIRCRAFT_LINKS : AIRCRAFT_LINKS.slice(0, 1))]) {
          await expect(credit.locator(`a[href="${href}"]`)).toBeVisible();
        }
      });
    }
  }

  test("the legend has the aircraft file's full credit, which the strip on the map has no room for", async ({ page }) => {
    await page.setViewportSize(MOBILE_VIEWPORT);
    await mockFlightApi(page);
    await page.goto("/");
    await waitForMapReady(page);
    await page.getByRole("button", { name: "Legend", exact: true }).click();
    const credit = page.locator(".map-legend-credit");
    await expect(credit).toHaveText("Contains information from Mictronics Aircraft Database which is made available under the ODC Attribution License");
    for (const href of AIRCRAFT_LINKS) await expect(credit.locator(`a[href="${href}"]`)).toBeVisible();
  });

  test("selecting an aircraft opens the dossier as a bottom sheet, not a side panel", async ({ page }) => {
    await page.setViewportSize(MOBILE_VIEWPORT);
    await mockFlightApi(page);
    await mockSignIn(page);
    await page.goto("/");
    await waitForMapReady(page);

    const target = LIVE_FIXTURE.find((p) => p.icao24 === "4aad15")!;
    await setMapView(page, target.latitude, target.longitude, 11);
    await waitForPlanes(page);
    await selectDrawn(page, target.icao24);
    await expect(page.getByText("ICAO24 4AAD15")).toBeAttached({ timeout: 5_000 });

    const panel = page.locator(".details-panel");
    await expect(panel).toBeVisible();
    // Once it has stopped re-rendering and moving, however long that takes.
    const box = await settledBox(panel);
    // Bottom sheet: full viewport width, anchored to the bottom, not a
    // ~300px-wide column on the right (the desktop layout).
    expect(box.width).toBeGreaterThan(MOBILE_VIEWPORT.width * 0.9);
    // Within 15px, not exact — a scrollbar can shave a few px off the
    // effective viewport, which isn't the thing under test here.
    expect(Math.abs(box.y + box.height - MOBILE_VIEWPORT.height)).toBeLessThan(15);
    // Collapsed default: a short peek (handle, callsign, last update) so the
    // map keeps most of the screen, not the old third of it.
    expect(box.height).toBeLessThanOrEqual(MOBILE_VIEWPORT.height * 0.22);
    await expect(page.locator(".details-panel h2")).toBeVisible();
    await expect(page.locator(".details-panel-updated")).toBeVisible();
    await expect(page.locator(".details-panel-fields")).toBeHidden();
    for (const secondary of [".details-panel-eyebrow", ".details-panel-favorite-toggles", ".details-panel-meta--secondary"]) {
      await expect(page.locator(secondary), `${secondary} waits for the expanded sheet`).toBeHidden();
    }

    // The actual regression this whole fix is for: the selected plane must
    // sit above the sheet, not underneath it (the old absolute-overlay
    // sheet left the map at full height, so flyTo centered the marker at
    // the *container's* true center — right behind the sheet).
    // Retried until the selection's flyTo (800 ms, longer on a busy machine) has landed.
    await expect(async () => {
      const collapsedMarkerBox = await (await findMarkerNear(page, target.latitude, target.longitude)).boundingBox();
      expect(collapsedMarkerBox).not.toBeNull();
      expect(collapsedMarkerBox!.y + collapsedMarkerBox!.height).toBeLessThan(box.y);
    }).toPass({ timeout: 5_000 });

    await page.screenshot({ path: "/tmp/mobile-layout-dossier-collapsed.png" });

    // Expand: sheet grows to fit its content, map shrinks, plane re-centers
    // within that smaller area and must still clear the (now much taller) sheet.
    await page.locator(".details-panel-expand-toggle").click();
    await expect(page.locator(".details-panel-fields")).toBeVisible();
    await expect(page.locator(".details-panel-favorite-toggles")).toBeVisible();
    const expandedBox = await settledBox(panel); // after the CSS height transition (250 ms)
    // Content-sized, between the collapsed third and the 78% cap.
    expect(expandedBox.height).toBeGreaterThan(box.height);
    expect(expandedBox.height).toBeLessThanOrEqual(MOBILE_VIEWPORT.height * 0.78 + 1);

    // Retried until the re-centring panTo (500 ms) has landed.
    await expect(async () => {
      const expandedMarkerBox = await (await findMarkerNear(page, target.latitude, target.longitude)).boundingBox();
      expect(expandedMarkerBox).not.toBeNull();
      expect(expandedMarkerBox!.y + expandedMarkerBox!.height).toBeLessThan(expandedBox.y);
    }).toPass({ timeout: 5_000 });

    await page.screenshot({ path: "/tmp/mobile-layout-dossier-expanded.png" });

    // Collapse back: height and marker position both return to the peek.
    await page.locator(".details-panel-expand-toggle").click();
    await expect(page.locator(".details-panel-fields")).toBeHidden();
    const recollapsedBox = await settledBox(panel);
    expect(Math.abs(recollapsedBox.height - box.height)).toBeLessThan(2);

    await page.locator(".details-panel-close-x").click();
    await expect(panel).toBeHidden();
  });

  test("desktop layout is unchanged: header, inline search, and side-panel dossier", async ({ page }) => {
    await page.setViewportSize(DESKTOP_VIEWPORT);
    await mockFlightApi(page);
    await page.goto("/");
    await waitForMapReady(page);

    await expect(page.locator(".app-header")).toBeVisible();
    await expect(page.locator(".flight-search-fab")).toBeHidden();
    await expect(page.locator(".flight-search-input").first()).toBeVisible();

    const target = LIVE_FIXTURE.find((p) => p.icao24 === "4aad15")!;
    await setMapView(page, target.latitude, target.longitude, 11);
    await waitForPlanes(page);
    await selectDrawn(page, target.icao24);
    await expect(page.getByText("ICAO24 4AAD15")).toBeAttached({ timeout: 5_000 });

    const panel = page.locator(".details-panel");
    await expect(panel).toBeVisible();
    const box = await settledBox(panel);
    // Compact card anchored ~16px from the right edge, vertically
    // centered, sized to its content and capped well under the viewport
    // height — not a full-height sidebar (see FlightMap.css's
    // .details-panel comment: that used to paint directly over
    // .tracked-chip, which shares the same top-right corner).
    expect(box.width).toBeLessThan(320);
    expect(Math.abs(box.x + box.width - (DESKTOP_VIEWPORT.width - 16))).toBeLessThan(5);
    const verticalCenter = box.y + box.height / 2;
    expect(Math.abs(verticalCenter - DESKTOP_VIEWPORT.height / 2)).toBeLessThan(5);
    expect(box.height).toBeLessThan(DESKTOP_VIEWPORT.height - 150);
    // #550: the dossier starts clear of the Active/Seen chip, at this height and a shorter one.
    for (const height of [DESKTOP_VIEWPORT.height, 720]) {
      await page.setViewportSize({ width: DESKTOP_VIEWPORT.width, height });
      const gap = await page.evaluate(() => {
        const chip = document.querySelector(".tracked-chip")!.getBoundingClientRect();
        const dossier = document.querySelector(".details-panel")!.getBoundingClientRect();
        return dossier.top - chip.bottom;
      });
      expect(gap, `dossier top vs chip bottom at ${height}px`).toBeGreaterThanOrEqual(8);
      // Scrolled to the end, Close keeps clear space above the panel's bottom border.
      const clear = await page.evaluate(() => {
        const inner = document.querySelector(".details-panel-inner") as HTMLElement;
        inner.scrollTop = inner.scrollHeight;
        const close = document.querySelector(".details-panel-close")!.getBoundingClientRect();
        return document.querySelector(".details-panel")!.getBoundingClientRect().bottom - close.bottom;
      });
      expect(clear, `Close's clear space at ${height}px`).toBeGreaterThanOrEqual(16);
    }
    await page.setViewportSize(DESKTOP_VIEWPORT);

    await page.screenshot({ path: "/tmp/desktop-layout-dossier-panel.png" });
  });

  test("a short viewport (phone landscape, 844x390) gets the compact layout: every stack button is on-screen and hittable, and the dossier's close button is visible", async ({ page }) => {
    await page.setViewportSize(LANDSCAPE_PHONE);
    await mockFlightApi(page);
    await mockSignIn(page);
    await page.goto("/");
    await waitForMapReady(page);

    // The desktop chrome does not fit a 390px-tall viewport (a 423px stack and a
    // 200px-padded side card); the compact layout must take over even though the
    // width never dips below the 768px breakpoint.
    await expect(page.locator(".flight-search-fab")).toBeVisible();
    await expect(page.locator(".flight-search-input").first()).toBeHidden();

    // The boot screen (full viewport, z-index 1000) outlives waitForMapReady: it
    // waits for the basemap too. Hit-testing before it is gone finds the boot
    // screen, not the chrome (same wait as helpers.clickAt).
    await page.locator(".boot-screen").waitFor({ state: "detached", timeout: 20_000 });

    const buttons = [".flight-search-fab", ".favorites-panel-fab", ".map-legend-fab", ".map-locate-button"];
    for (const sel of buttons) {
      const loc = page.locator(sel);
      await expect(loc, `${sel} visible`).toBeVisible();
      const box = await loc.boundingBox();
      expect(box, `${sel} has a box`).not.toBeNull();
      expect(box!.y, `${sel} top edge on-screen`).toBeGreaterThanOrEqual(0);
      expect(box!.y + box!.height, `${sel} bottom edge on-screen`).toBeLessThanOrEqual(LANDSCAPE_PHONE.height);
      // Hit test at the button's centre: the scale bar or another
      // stack button must not be sitting on top of it (the old layout's scripted
      // Legend/Locate clicks timed out exactly this way).
      const covered = await loc.evaluate((el) => {
        const r = el.getBoundingClientRect();
        const top = document.elementFromPoint((r.left + r.right) / 2, (r.top + r.bottom) / 2);
        return top == null || !(top === el || el.contains(top));
      });
      expect(covered, `${sel} hittable`).toBe(false);
      await loc.click({ trial: true, timeout: 5_000 });
    }

    // Selecting a plane opens the bottom sheet, not the desktop side card, and
    // its ✕ is a real on-screen target (the desktop Close button sat at y=729).
    const target = LIVE_FIXTURE.find((p) => p.icao24 === "4aad15")!;
    await setMapView(page, target.latitude, target.longitude, 11);
    await waitForPlanes(page);
    await selectDrawn(page, target.icao24);
    await expect(page.getByText("ICAO24 4AAD15")).toBeAttached({ timeout: 5_000 });

    const panel = page.locator(".details-panel");
    await expect(panel).toBeVisible();
    const box = await settledBox(panel);
    expect(box.width, "bottom sheet spans the viewport width").toBeGreaterThan(LANDSCAPE_PHONE.width * 0.9);
    expect(Math.abs(box.y + box.height - LANDSCAPE_PHONE.height), "anchored to the bottom").toBeLessThan(15);

    const closeX = page.locator(".details-panel-close-x");
    await expect(closeX).toBeVisible();
    const cbox = await settledBox(closeX);
    expect(cbox.y, "✕ top edge on-screen").toBeGreaterThanOrEqual(0);
    expect(cbox.y + cbox.height, "✕ bottom edge on-screen").toBeLessThanOrEqual(LANDSCAPE_PHONE.height);
    await closeX.click({ trial: true, timeout: 5_000 });

    await page.screenshot({ path: "/tmp/mobile-layout-landscape-dossier.png" });
  });

  test("at 375x667 the expanded dossier's last row is reachable: scrolled to the end its bottom sits at or above the sheet's bottom", async ({ page }) => {
    await page.setViewportSize(SHORT_PHONE);
    await mockFlightApi(page);
    await mockSignIn(page);
    // A known route with wrapping airport names: the dossier is taller than the
    // 78dvh sheet, which is exactly when the last row was clipped and unreachable.
    await page.route("**/api/aircraft/4aad15*", (route) =>
      route.fulfill({
        json: {
          icao24: "4aad15",
          registration: "TC-RSC",
          model: "Bombardier Learjet 45 XR",
          operator: "Redstar Aviation",
          originAirport: "LEAL",
          originAirportName: "Alicante-Elche Miguel Hernández Airport",
          originAirportIata: "ALC",
          destinationAirport: "ESSA",
          destinationAirportName: "Stockholm Arlanda Airport",
          destinationAirportIata: "ARN",
          flightMinutes: 135,
          etaMinutes: 20,
          cruisingAltitudeM: 13106,
          flightPhase: "DESCENDING",
          staleExplanation: null,
          legStartAt: null,
        },
      }),
    );
    await page.goto("/");
    await waitForMapReady(page);

    const target = LIVE_FIXTURE.find((p) => p.icao24 === "4aad15")!;
    await setMapView(page, target.latitude, target.longitude, 11);
    await waitForPlanes(page);
    await selectDrawn(page, target.icao24);
    await page.getByText("ICAO24 4AAD15").waitFor({ state: "attached", timeout: 5_000 });
    await expect(page.locator(".details-panel-field", { hasText: "Registration" })).toContainText("TC-RSC", { timeout: 5_000 });

    await page.locator(".details-panel-expand-toggle").click();
    await expect(page.locator(".details-panel-fields")).toBeVisible();
    await settledBox(page.locator(".details-panel"));

    const m = await page.evaluate(() => {
      const inner = document.querySelector(".details-panel-inner") as HTMLElement;
      // Scroll the sheet's own scrolling box all the way to the end.
      inner.scrollTop = inner.scrollHeight;
      const sheet = document.querySelector(".details-panel")!.getBoundingClientRect();
      const dds = document.querySelectorAll(".details-panel-fields dd");
      const last = dds[dds.length - 1]!.getBoundingClientRect();
      return {
        overflow: inner.scrollHeight - inner.clientHeight,
        lastLabel: dds[dds.length - 1]!.previousElementSibling?.textContent ?? "",
        lastBottom: last.bottom,
        sheetBottom: sheet.bottom,
      };
    });
    // A real scroll case: the dossier genuinely outgrows the sheet, so "the last
    // row is reachable" is not a vacuous pass.
    expect(m.overflow, "expanded dossier outgrows the 78dvh sheet").toBeGreaterThan(0);
    expect(m.lastBottom, `last row (${m.lastLabel}) bottom vs sheet bottom`).toBeLessThanOrEqual(m.sheetBottom + 0.5);
  });

  test("expanding the sheet keeps the attribution clear of the FAB column, and the buttons the sheet covers are gone rather than half-tappable (#421)", async ({ page }) => {
    await page.setViewportSize(MOBILE_VIEWPORT);
    await clockAtFixtures(page); // hours later the sheet has fewer rows
    await mockFlightApi(page);
    await mockSignIn(page); // the whole column: favourites and the account button too
    // A known route, so the sheet is content-sized and genuinely tall: that is
    // when its top edge crosses the FAB column.
    await page.route("**/api/aircraft/4aad15*", (route) =>
      route.fulfill({
        json: {
          icao24: "4aad15",
          registration: "TC-RSC",
          model: "Bombardier Learjet 45 XR",
          operator: "Redstar Aviation",
          originAirport: "LEAL",
          originAirportName: "Alicante-Elche Miguel Hernández Airport",
          originAirportIata: "ALC",
          destinationAirport: "ESSA",
          destinationAirportName: "Stockholm Arlanda Airport",
          destinationAirportIata: "ARN",
          flightMinutes: 135,
          etaMinutes: 20,
          cruisingAltitudeM: 13106,
          flightPhase: "DESCENDING",
          staleExplanation: null,
          legStartAt: null,
        },
      }),
    );
    await page.goto("/");
    await waitForMapReady(page);

    const target = LIVE_FIXTURE.find((p) => p.icao24 === "4aad15")!;
    await page.locator(".flight-search-fab").click();
    await (await searchFlight(page, target.callsign!)).getByRole("button", { name: "Go to" }).click();
    await expect(page.locator(".details-panel-title")).toHaveText(target.callsign!);

    await page.locator(".details-panel-expand-toggle").click();
    await expect(page.locator(".details-panel")).toHaveClass(/details-panel--expanded/);
    // Until the sheet's height transition has settled, so the clip has settled.
    await settledBox(page.locator(".details-panel"));

    const hit = (sel: string) => `(() => {
      const b = document.querySelector(${JSON.stringify(sel)}).getBoundingClientRect();
      const el = document.elementFromPoint(b.x + b.width / 2, b.y + b.height / 2);
      return !!el && !!el.closest(".left-overlay-stack > *");
    })()`;

    const geo = await page.evaluate(() => {
      const r = (sel: string) => document.querySelector(sel)!.getBoundingClientRect();
      const attrib = r(".maplibregl-ctrl-attrib");
      return {
        attribLeft: attrib.left,
        attribRight: attrib.right,
        attribDisplay: getComputedStyle(document.querySelector(".maplibregl-ctrl-attrib")!).display,
        stackRight: r(".left-overlay-stack").right,
        stackBottom: r(".left-overlay-stack").bottom,
        sheetTop: r(".details-panel").top,
      };
    });
    // The licence stays on screen — moved clear of the buttons, not removed.
    expect(geo.attribDisplay).not.toBe("none");
    expect(geo.attribRight).toBeLessThanOrEqual(MOBILE_VIEWPORT.width + 1);
    expect(geo.attribLeft, "attribution clears the FAB column").toBeGreaterThanOrEqual(geo.stackRight);
    expect(geo.stackBottom, "column clipped to the sheet's top").toBeLessThanOrEqual(geo.sheetTop + 1);
    // The bottom button the sheet covers is gone, not half-usable.
    expect(await page.evaluate(hit(".map-locate"))).toBe(false);

    // Collapsing gives the whole column back.
    await page.locator(".details-panel-expand-toggle").click();
    await expect(page.locator(".details-panel")).not.toHaveClass(/details-panel--expanded/);
    await settledBox(page.locator(".details-panel"));
    expect(await page.evaluate(hit(".map-locate"))).toBe(true);
  });
});
