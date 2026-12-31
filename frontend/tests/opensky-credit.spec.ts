import { expect, test, type Locator, type Page } from "@playwright/test";
import { mockFlightApi, mockSignIn, waitForMapReady } from "./helpers";

// The OpenSky Network's terms ask to be named: on the loading screen and in
// the Active/Seen chip. offline-shell.spec.ts has the same without a server.

const SIZES = [
  { width: 390, height: 844 },
  { width: 1280, height: 800 },
];

async function expectOpenSkyLink(link: Locator): Promise<void> {
  await expect(link).toHaveAttribute("href", "https://opensky-network.org");
  await expect(link).toHaveAttribute("target", "_blank");
  await expect(link).toHaveAttribute("rel", "noopener noreferrer");
}

/** The link itself is what a tap in its middle and near its corners hits. */
const isHit = (link: Locator) =>
  link.evaluate((el) => {
    const b = el.getBoundingClientRect();
    return [[0.5, 0.5], [0.05, 0.1], [0.95, 0.9]].every(([x, y]) => document.elementFromPoint(b.x + b.width * x, b.y + b.height * y) === el);
  });

async function chipBox(page: Page) {
  return (await page.locator(".tracked-chip").boundingBox())!;
}

for (const size of SIZES) {
  test(`the loading screen credits The OpenSky Network at ${size.width}x${size.height}`, async ({ page }) => {
    await page.setViewportSize(size);
    await mockFlightApi(page);
    await page.route("**/api/flights/live**", () => {}); // never answers: the screen stays
    await page.goto("/");
    await expect(page.locator(".boot-credit")).toHaveText("Aircraft positions: The OpenSky Network");
    const link = page.locator(".boot-screen:not(.boot-screen--hidden)").getByRole("link", { name: "The OpenSky Network" });
    await expect(link).toBeInViewport({ ratio: 1 });
    await expectOpenSkyLink(link);
    await expect.poll(() => isHit(link)).toBe(true);
    expect((await link.boundingBox())!.height).toBeGreaterThanOrEqual(44);
  });

  test(`the Active/Seen chip credits OpenSky, apart from the counts, at ${size.width}x${size.height}`, async ({ page }) => {
    await page.setViewportSize(size);
    await mockFlightApi(page, { activeCount: 128_400, seenCount: 312_000 });
    await page.goto("/");
    await waitForMapReady(page);
    await expect(page.locator(".tracked-chip-row--active")).toContainText("128,400");
    const link = page.locator(".tracked-chip").getByRole("link", { name: "Data: OpenSky" });
    await expect(link).toBeInViewport({ ratio: 1 });
    await expectOpenSkyLink(link);
    await expect.poll(() => isHit(link)).toBe(true);
    const [chip, credit, counts] = [await chipBox(page), (await link.boundingBox())!, (await page.locator(".tracked-chip-rows").boundingBox())!];
    expect(credit.y).toBeGreaterThanOrEqual(counts.y + counts.height);
    expect(credit.width).toBeGreaterThanOrEqual(chip.width - 2); // the whole strip, border aside
    expect(credit.height).toBeGreaterThanOrEqual(24);
    expect(chip.height).toBeLessThanOrEqual(66); // as before the credit: no more of the map covered
  });
}

test("a new count neither moves the chip nor takes the focus from its link", async ({ page }) => {
  let active = 12_840;
  await mockFlightApi(page, { seenCount: 31_200 });
  await page.route(/\/api\/flights\/live\/count\?active=true/, (route) => route.fulfill({ json: active }));
  await page.clock.install();
  await page.goto("/");
  await waitForMapReady(page);
  await expect(page.locator(".tracked-chip-row--active")).toContainText("12,840");
  const link = page.locator(".tracked-chip-credit");
  await link.focus();
  const before = await chipBox(page);
  active = 12_911;
  await page.clock.runFor(80_000);
  await expect(page.locator(".tracked-chip-row--active")).toContainText("12,911");
  await expect(link).toBeFocused();
  expect(await chipBox(page)).toEqual(before);
});

test("Tab during loading goes to the app, not to the loading screen's link, which is about to go", async ({ page }) => {
  await mockFlightApi(page);
  await mockSignIn(page);
  let answer = () => {};
  const held = new Promise<void>((resolve) => (answer = resolve));
  await page.route("**/api/flights/live**", async (route) => {
    await held;
    await route.fallback();
  });
  await page.goto("/");
  const account = page.locator(".profile-header-button");
  await expect(page.locator(".boot-credit-link")).toBeVisible();
  await expect(account).toBeAttached();
  await page.keyboard.press("Tab");
  await expect(account).toBeFocused();
  answer();
  await expect(page.locator(".boot-screen")).toHaveCount(0);
  await expect(account).toBeFocused();
});

test("the link's focus ring stays inside its strip, clear of the counts", async ({ page }) => {
  await mockFlightApi(page);
  await page.goto("/");
  await waitForMapReady(page);
  const link = page.locator(".tracked-chip-credit");
  await page.keyboard.press("Tab"); // so that focus shows its ring
  await link.focus();
  const ring = await link.evaluate((el) => {
    const s = getComputedStyle(el);
    return { visible: el.matches(":focus-visible"), style: s.outlineStyle, width: parseFloat(s.outlineWidth), offset: parseFloat(s.outlineOffset) };
  });
  expect(ring).toMatchObject({ visible: true, style: "solid" });
  expect(ring.width).toBeGreaterThanOrEqual(2);
  expect(ring.width + ring.offset).toBeLessThanOrEqual(0); // how far it reaches outside the link
});

test.describe("by touch", () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });

  // A touch browser moves a tap to the nearest thing that takes clicks, which
  // elementFromPoint doesn't show. So: real taps, a fingertip wide.
  test("a tap on the counts stays there, and one on the credit opens OpenSky", async ({ page, context }) => {
    await mockFlightApi(page, { activeCount: 12_840, seenCount: 31_200 });
    await context.route("https://opensky-network.org/**", (route) => route.fulfill({ body: "" }));
    await page.goto("/");
    await waitForMapReady(page);
    await expect(page.locator(".tracked-chip-row--active")).toContainText("12,840");
    await page.evaluate(() => {
      const w = window as unknown as { taps: string[] };
      w.taps = [];
      document.addEventListener("click", (e) => {
        const at = e.target as Element;
        w.taps.push(at.closest(".tracked-chip-credit") ? "credit" : at.closest(".tracked-chip-rows") ? "counts" : at.className);
      }, true);
    });
    const taps = () => page.evaluate(() => (window as unknown as { taps: string[] }).taps);
    const cdp = await context.newCDPSession(page);
    const tap = async (x: number, y: number, radius: number) => {
      const before = (await taps()).length;
      await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x, y, radiusX: radius, radiusY: radius }] });
      await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
      await expect.poll(async () => (await taps()).length).toBe(before + 1);
      return (await taps())[before];
    };

    const rows = (await page.locator(".tracked-chip-rows").boundingBox())!;
    for (const radius of [1, 15]) {
      for (const up of [1, 4, 8, 12, 20, rows.height - 2]) {
        const where = `${up} px above the counts' lower edge, ${radius} px finger`;
        expect(await tap(rows.x + rows.width / 2, rows.y + rows.height - up, radius), where).toBe("counts");
      }
    }
    expect(context.pages()).toHaveLength(1);

    const credit = (await page.locator(".tracked-chip-credit").boundingBox())!;
    const opened = context.waitForEvent("page");
    expect(await tap(credit.x + credit.width / 2, credit.y + credit.height / 2, 15)).toBe("credit");
    await opened;
  });
});
