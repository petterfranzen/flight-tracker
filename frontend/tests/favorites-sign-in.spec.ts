import { expect, test, type Locator, type Page, type Route } from "@playwright/test";
import { LIVE_FIXTURE, mockFlightApi, mockSignIn, renderedWatchedAirports, searchFlight, waitForMapReady, type MockProfile, type ProfileLists } from "./helpers";
import { cookieNameFor } from "../src/persist";
import { LAST_FLIGHT_KEY } from "../src/selection/lastFlight";
import { UNITS_KEY } from "../src/units";

// Favourites and watched flights belong to a signed-in profile (section9-hq
// #575). Signed out, their controls ask to sign in and save nothing; while the
// server offers no sign-in they are for everyone and kept in the browser; a
// failing server never signs anyone out.

// Each test boots the map, some of them twice, under software WebGL.
test.setTimeout(60_000);

const DESKTOP = { width: 1280, height: 800 };
const PHONE = { width: 390, height: 844 };

const OFFERED_KEY = "flighttracker:signInOffered";
const LIST_KEYS = ["flighttracker:favoriteAircraft", "flighttracker:favoriteRoutes", "flighttracker:watchedFlights"];
const QUEUE_KEY = "flighttracker:profileQueue";
const LEFT_KEY = "flighttracker:profileLeft";
const NOTIFY_KEY = "flighttracker:watchNotify";

const target = LIVE_FIXTURE.find((p) => p.icao24 === "4aad15")!;
const AIRCRAFT = { icao24: "4ca7b5", registration: "EI-DEF", callsign: "RYR1" };
const WATCHED = { flightNumber: "SK527", date: "2026-11-07", airport: "ARN", label: "ARN → LHR" };
const LISTS: ProfileLists = { aircraft: [AIRCRAFT], watched: [WATCHED] };
const ROUTE = { origin: "ESSA", originName: "Stockholm Arlanda", originIata: "ARN", destination: "ESNQ", destinationName: "Kiruna", destinationIata: "KRN" };
const SCHEDULE_ROW = {
  flightNumber: "SK527",
  callsign: null,
  direction: "departures",
  airport: "ARN",
  departureIata: "ARN",
  arrivalIata: "LHR",
  scheduled: "2026-11-07T10:05:00Z",
  estimated: null,
  actual: null,
  gate: "F58",
  terminal: "5",
  statusCode: "SCH",
  status: "Scheduled",
  icao24: null,
  airborne: false,
};

async function boot(page: Page, viewport: { width: number; height: number }): Promise<void> {
  await page.setViewportSize(viewport);
  await mockFlightApi(page);
  await page.route("**/api/schedule/search*", (route) => route.fulfill({ json: [SCHEDULE_ROW] }));
  await page.goto("/");
  await ready(page);
}

async function ready(page: Page): Promise<void> {
  await waitForMapReady(page, 30_000);
  await page.locator(".boot-screen").waitFor({ state: "detached", timeout: 30_000 });
}

/** The sign-in providers this browser last heard of, before the first load; null for never having heard. */
async function seedOffered(page: Page, last: string | null): Promise<void> {
  await page.addInitScript(
    ([key, value]) => {
      if (value === null || sessionStorage.getItem("seeded:offered")) return;
      sessionStorage.setItem("seeded:offered", "1");
      localStorage.setItem(key!, value);
    },
    [OFFERED_KEY, last],
  );
}

const isPhone = (page: Page) => page.viewportSize()!.width <= 768;

async function openSearch(page: Page): Promise<void> {
  if (isPhone(page)) await page.locator(".flight-search-fab").click();
}

/** Selects a plane through the search panel and opens its whole dossier. */
async function openDossier(page: Page): Promise<void> {
  await openSearch(page);
  await page.route("**/api/schedule/search*", (route) => route.fulfill({ json: [] }));
  await (await searchFlight(page, target.callsign!)).getByRole("button", { name: "Go to" }).click();
  await expect(page.locator(".details-panel-title")).toHaveText(target.callsign!);
  if (isPhone(page)) await page.locator(".details-panel-expand-toggle").click();
}

const favoriteToggle = (page: Page) => page.getByRole("button", { name: "Favorite this aircraft", exact: true });
const signInMenu = (page: Page) => page.getByRole("dialog", { name: "Sign in" });
/** What replaces the account menu before anything is lost. */
const unsavedView = (page: Page) => page.getByRole("dialog", { name: "Unsaved changes" });
const favoritesButton = (page: Page) => page.locator(isPhone(page) ? ".favorites-panel-fab" : ".favorites-panel-toggle");
const accountButton = (page: Page) => page.locator(isPhone(page) ? ".profile-fab" : ".profile-header-button");

/** Every list this browser holds, in localStorage and the cookie copies, with the empty ones left out. */
function storedLists(page: Page): Promise<Record<string, string>> {
  return page.evaluate(
    ({ keys, cookies }) => {
      const out: Record<string, string> = {};
      for (const key of keys) {
        const value = localStorage.getItem(key);
        if (value && value !== "[]" && value !== "{}") out[key] = value;
      }
      for (const part of document.cookie.split("; ")) {
        const [name, value] = part.split("=");
        if (cookies.includes(name) && decodeURIComponent(value) !== "[]") out[name] = decodeURIComponent(value);
      }
      return out;
    },
    { keys: [...LIST_KEYS, QUEUE_KEY, LEFT_KEY], cookies: LIST_KEYS.map(cookieNameFor) },
  );
}

async function expectSignInPrompt(page: Page): Promise<Locator> {
  const menu = signInMenu(page);
  await expect(menu).toBeVisible();
  await expect(menu).toContainText("Sign in to save favourites and watch flights");
  await expect(menu.getByRole("link", { name: "Continue with Google" })).toBeFocused();
  await expect(menu.getByRole("link", { name: "Continue with GitHub" })).toBeInViewport();
  return menu;
}

async function signOut(page: Page): Promise<void> {
  await accountButton(page).click();
  await page.getByRole("button", { name: "Sign out" }).click();
}

for (const viewport of [DESKTOP, PHONE]) {
  const size = `${viewport.width}px`;

  test(`signed out at ${size}: the favourite button asks to sign in, saves nothing, and Escape goes back to it`, async ({ page }) => {
    await mockSignIn(page, {}, false);
    await boot(page, viewport);
    await openDossier(page);

    await favoriteToggle(page).click();
    const menu = await expectSignInPrompt(page);
    await page.screenshot({ path: test.info().outputPath(`sign-in-prompt-${size}.png`) });
    await expect(favoriteToggle(page)).toHaveAttribute("aria-pressed", "false");
    expect(await storedLists(page)).toEqual({});

    // One Escape closes the prompt only.
    await page.keyboard.press("Escape");
    await expect(menu).toBeHidden();
    await expect(page.locator(".details-panel")).toBeVisible();
    await expect(favoriteToggle(page)).toBeFocused();
  });

  test(`signed out at ${size}: Watch and both empty panels ask to sign in`, async ({ page }) => {
    await mockSignIn(page, {}, false);
    await boot(page, viewport);

    await openSearch(page);
    await expect(page.locator(".flight-search-panel")).toContainText("Sign in to watch flights.");
    const hit = await searchFlight(page, "SK527", "SK527 ARN → LHR");
    await hit.getByRole("button", { name: "Watch", exact: true }).click();
    const menu = await expectSignInPrompt(page);
    await page.screenshot({ path: test.info().outputPath(`watch-prompt-${size}.png`) });
    await expect(page.locator(".flight-search-item")).toHaveCount(0);
    await page.keyboard.press("Escape");
    await expect(menu).toBeHidden();

    await favoritesButton(page).click();
    const favorites = page.locator(".favorites-panel-content");
    await expect(favorites).toContainText("Sign in to save favorites");
    await page.screenshot({ path: test.info().outputPath(`favorites-signed-out-${size}.png`) });
    await favorites.getByRole("button", { name: "Sign in" }).click();
    await expectSignInPrompt(page);
    expect(await storedLists(page)).toEqual({});
  });

  // What the browser last heard decides when there is no answer now.
  for (const [name, answer, last] of [
    ["sign-in off", "off", null],
    ["sign-in off, on before", "off", "google"],
    ["no answer, never one before", "none", null],
    ["no answer, sign-in off before", "none", ""],
  ] as const) {
    test(`${name} at ${size}: favourites and watching work for everyone, kept in this browser`, async ({ page }) => {
      const profile = await mockSignIn(page, LISTS, false);
      await seedOffered(page, last);
      if (answer === "off") profile.offered = [];
      else profile.down = true;
      const asked: string[] = [];
      page.on("request", (r) => {
        if (/\/api\/profile/.test(r.url())) asked.push(r.url());
      });
      const answered = page.waitForResponse("**/api/auth/providers");
      await boot(page, viewport);
      await answered;
      await expect(accountButton(page)).toHaveCount(0);
      if (!isPhone(page)) await expect(favoritesButton(page)).toHaveText("★ Favorites (1) ▼");

      await openSearch(page);
      await expect(page.locator(".flight-search-item")).toHaveCount(1);
      await page.route("**/api/schedule/search*", (route) => route.fulfill({ json: [{ ...SCHEDULE_ROW, flightNumber: "SK900" }] }));
      await (await searchFlight(page, "SK900", "SK900 ARN → LHR")).getByRole("button", { name: "Watch", exact: true }).click();
      await expect(page.locator(".flight-search-item")).toHaveCount(2);
      if (isPhone(page)) await page.locator(".flight-search-panel-close").click();
      await openDossier(page);
      await favoriteToggle(page).click();
      await expect(favoriteToggle(page)).toHaveAttribute("aria-pressed", "true");
      await expect(signInMenu(page)).toHaveCount(0);

      await page.reload();
      await ready(page);
      const lists = await storedLists(page);
      expect(lists[LIST_KEYS[0]]).toContain(AIRCRAFT.icao24);
      expect(lists[LIST_KEYS[0]]).toContain(target.icao24);
      expect(lists[LIST_KEYS[2]]).toContain("SK900");
      if (isPhone(page)) {
        await favoritesButton(page).click();
        await expect(page.locator(".favorites-panel-item")).toHaveCount(2);
      } else await expect(favoritesButton(page)).toHaveText("★ Favorites (2) ▼");
      // An answer of "on" before may have the page ask once, before it hears otherwise; never a change sent.
      expect([profile.favorites.size, profile.watched.size]).toEqual([0, 0]);
      if (last !== "google") expect(asked).toEqual([]);
    });
  }

  test(`no answer, sign-in on before, at ${size}: a favourite offers to try again, and the lists stay unseen`, async ({ page }) => {
    (await mockSignIn(page, LISTS, false)).down = true;
    await seedOffered(page, "google,github");
    await boot(page, viewport);
    await expect(accountButton(page)).toHaveAccessibleName("Account: could not be loaded");
    await openDossier(page);
    await favoriteToggle(page).click();
    const menu = page.getByRole("dialog", { name: "Account not loaded" });
    await expect(menu.getByRole("button", { name: "Try again" })).toBeVisible();
    await expect(favoriteToggle(page)).toHaveAttribute("aria-pressed", "false");
    expect((await storedLists(page))[LIST_KEYS[0]]).toBe(JSON.stringify([AIRCRAFT]));
  });

  test(`signed in at ${size}: favourites and watches are saved to the profile`, async ({ page }) => {
    const profile = await mockSignIn(page);
    await boot(page, viewport);
    await openSearch(page);
    await (await searchFlight(page, "SK527", "SK527 ARN → LHR")).getByRole("button", { name: "Watch", exact: true }).click();
    await expect(page.locator(".flight-search-item")).toHaveCount(1);
    if (isPhone(page)) await page.locator(".flight-search-panel-close").click();
    await openDossier(page);
    await favoriteToggle(page).click();
    await expect(favoriteToggle(page)).toHaveAttribute("aria-pressed", "true");
    await expect(signInMenu(page)).toHaveCount(0);
    await expect.poll(() => [profile.favorites.size, profile.watched.size]).toEqual([1, 1]);
  });

  test(`signing out at ${size} leaves nothing of the account on screen or in the browser`, async ({ page }) => {
    await mockSignIn(page, LISTS);
    await boot(page, viewport);
    // A notification opt-in names the flight, so it has to go as well.
    await page.evaluate(
      ([key, flight]) => localStorage.setItem(key, JSON.stringify({ [flight]: { enabled: true } })),
      [NOTIFY_KEY, "SK527|2099-11-07|ARN"],
    );
    await expect.poll(async () => (await renderedWatchedAirports(page)).length + (await page.locator(".flight-search-item").count())).toBeGreaterThan(0);
    // The browser's own, not the account's: these stay.
    const own = { [LAST_FLIGHT_KEY]: JSON.stringify({ icao24: target.icao24, callsign: target.callsign, savedAt: Date.now() }), [UNITS_KEY]: "aviation" };
    await page.evaluate((items) => Object.entries(items).forEach(([key, value]) => localStorage.setItem(key, value)), own);

    await signOut(page);
    await expect(accountButton(page)).toHaveAccessibleName("Sign in");
    await expect(page.locator(".flight-search-item")).toHaveCount(0);
    await expect(page.locator(".flight-search-count")).toHaveCount(0);
    await expect.poll(async () => (await renderedWatchedAirports(page)).length).toBe(0);
    await favoritesButton(page).click();
    await expect(page.locator(".favorites-panel-content")).toContainText("Sign in to save favorites");
    await expect(page.locator(".favorites-panel-item")).toHaveCount(0);
    expect(await storedLists(page)).toEqual({});
    expect(await page.evaluate((key) => localStorage.getItem(key), NOTIFY_KEY)).toBe("{}");
    expect(await page.evaluate((keys) => Object.fromEntries(keys.map((key) => [key, localStorage.getItem(key)])), Object.keys(own))).toEqual(own);
  });
}

for (const viewport of [DESKTOP, PHONE]) {
  for (const answer of ["Add to this account", "No, remove from this browser"]) {
    test(`sign-in switched on at ${viewport.width}px: earlier lists go out of sight, and the first person to sign in is asked: ${answer}`, async ({ page }) => {
      const profile = await mockSignIn(page, { ...LISTS, routes: [ROUTE] }, false);
      profile.offered = [];
      await boot(page, viewport);
      await openSearch(page);
      await expect(page.locator(".flight-search-item")).toHaveCount(1);

      profile.offered = ["google", "github"];
      await page.reload();
      await ready(page);
      await expect(accountButton(page)).toHaveAccessibleName("Sign in");
      await expect(page.locator(".flight-search-item")).toHaveCount(0);
      await favoritesButton(page).click();
      await expect(page.locator(".favorites-panel-content")).toContainText("Sign in to save favorites");
      await expect(page.locator(".favorites-panel-item")).toHaveCount(0);
      expect((await storedLists(page))[LIST_KEYS[0]]).toContain(AIRCRAFT.icao24);

      // The provider redirects back to "/" with a session.
      profile.signedIn = true;
      await page.reload();
      await ready(page);
      const menu = page.getByRole("dialog", { name: "Signed in with Google" });
      const question = "Saved in this browser, but not in any account: 1 aircraft, 1 route, 1 watched flight. They may be someone else's. Add them to this account?";
      await expect(menu).toContainText(question);
      await page.screenshot({ path: test.info().outputPath(`first-sign-in-${viewport.width}px.png`) });
      const untouched = async () => {
        expect([profile.favorites.size, profile.watched.size]).toEqual([0, 0]);
        const left = (await storedLists(page))[LEFT_KEY];
        for (const text of [AIRCRAFT.icao24, "ESNQ|ESSA", WATCHED.flightNumber]) expect(left).toContain(text);
      };

      // Closed without an answer: nothing happens to them, and the next visit asks again.
      await menu.getByRole("button", { name: "Close" }).click();
      await expect(menu).toBeHidden();
      await untouched();
      await page.reload();
      await ready(page);
      await expect(menu).toContainText(question);
      await page.keyboard.press("Escape");
      await expect(menu).toBeHidden();
      await untouched();

      await accountButton(page).click();
      await menu.getByRole("button", { name: answer }).click();
      await expect.poll(async () => (await storedLists(page))[LEFT_KEY]).toBeUndefined();
      const added = answer.startsWith("Add");
      await expect.poll(() => [profile.favorites.size, profile.watched.size]).toEqual(added ? [2, 1] : [0, 0]);
      await favoritesButton(page).click();
      await expect(page.locator(".favorites-panel-item")).toHaveCount(added ? 2 : 0);

      // Answered once and for all: the second person hears nothing of it.
      await signOut(page);
      await expect(accountButton(page)).toHaveAccessibleName("Sign in");
      expect(await storedLists(page)).toEqual({});
      Object.assign(profile, { signedIn: true, account: "tag-b", favorites: new Map(), watched: new Map() });
      await page.reload();
      await ready(page);
      await expect(accountButton(page)).toHaveAccessibleName("Account: signed in with Google");
      await accountButton(page).click();
      await expect(menu).toContainText("Synced to your Google account");
      await expect(menu).not.toContainText("Saved in this browser");
    });
  }
}

test("sign-in switched off while signed in: the lists stay, and changes wait until it is on again", async ({ page }) => {
  const profile = await mockSignIn(page, LISTS);
  profile.offered = [];
  await boot(page, DESKTOP);
  await expect(accountButton(page)).toHaveCount(0);
  await expect(favoritesButton(page)).toHaveText("★ Favorites (1) ▼");
  await openDossier(page);
  await favoriteToggle(page).click();
  await expect(favoritesButton(page)).toHaveText("★ Favorites (2) ▼");
  await page.reload();
  await ready(page);
  await expect(favoritesButton(page)).toHaveText("★ Favorites (2) ▼");
  expect((await storedLists(page))[QUEUE_KEY]).toContain(target.icao24);
  expect(profile.favorites.size).toBe(1);

  profile.offered = ["google"];
  await page.reload();
  await ready(page);
  await expect(accountButton(page)).toHaveAccessibleName("Account: signed in with Google");
  await expect.poll(() => profile.favorites.size).toBe(2);
  await expect(favoritesButton(page)).toHaveText("★ Favorites (2) ▼");
  await expect(page.locator("#profile-menu")).toBeHidden();
});

for (const signedOut of [true, false]) {
  test(`sign-in switched off with the question unanswered, ${signedOut ? "signed out" : "still signed in"}: the earlier lists are shown, and asked about when it is on again`, async ({ page }) => {
    const profile = await mockSignIn(page, { ...LISTS, routes: [ROUTE] }, false);
    profile.offered = [];
    await boot(page, DESKTOP);
    Object.assign(profile, { offered: ["google"], signedIn: true });
    await page.reload();
    await ready(page);
    const menu = page.getByRole("dialog", { name: "Signed in with Google" });
    const question = "not in any account: 1 aircraft, 1 route, 1 watched flight.";
    await expect(menu).toContainText(question);
    await page.keyboard.press("Escape");
    await expect(favoritesButton(page)).toHaveText("★ Favorites ▼");
    if (signedOut) await signOut(page);

    profile.offered = [];
    await page.reload();
    await ready(page);
    await expect(favoritesButton(page)).toHaveText("★ Favorites (2) ▼");
    await expect(accountButton(page)).toHaveCount(0);
    await openSearch(page);
    await expect(page.locator(".flight-search-item")).toHaveCount(1);
    // Theirs like any other: one removed now stays removed.
    await favoritesButton(page).click();
    await page.locator(".favorites-panel-item", { hasText: "KRN" }).locator(".favorites-panel-item-remove").click();
    await expect(page.locator(".favorites-panel-item")).toHaveCount(1);
    await page.reload();
    await ready(page);
    await expect(favoritesButton(page)).toHaveText("★ Favorites (1) ▼");

    Object.assign(profile, { offered: ["google"], signedIn: true });
    await page.reload();
    await ready(page);
    await expect(menu).toContainText("not in any account: 1 aircraft, 1 watched flight.");
    expect([profile.favorites.size, profile.watched.size]).toEqual([0, 0]);
    await menu.getByRole("button", { name: "Add to this account" }).click();
    await expect.poll(() => [profile.favorites.size, profile.watched.size]).toEqual([1, 1]);
  });
}

for (const viewport of [DESKTOP, PHONE]) {
  test(`more earlier favorites than an account holds at ${viewport.width}px: the newest are added, and the menu says what stays`, async ({ page }) => {
    const many = Array.from({ length: 203 }, (_, i) => ({ ...AIRCRAFT, icao24: `a${String(i).padStart(5, "0")}` }));
    const profile = await mockSignIn(page, { aircraft: many }, false);
    profile.offered = [];
    await boot(page, viewport);
    Object.assign(profile, { offered: ["google"], signedIn: true });
    await page.reload();
    await ready(page);
    const menu = page.getByRole("dialog", { name: "Signed in with Google" });
    await expect(menu).toContainText("not in any account: 203 aircraft.");
    await menu.getByRole("button", { name: "Add to this account" }).click();
    await expect(menu.getByRole("status")).toHaveText(
      "Your account is full: it holds 200 favorites and 50 watched flights. The newest were added. The rest stays in this browser until you remove it.",
    );
    await expect(menu).toContainText("not in any account: 3 aircraft.");
    await page.screenshot({ path: test.info().outputPath(`account-full-${viewport.width}px.png`) });
    expect([...profile.favorites.keys()].sort()).toEqual(many.slice(3).map((a) => `aircraft|${a.icao24}`));
    await menu.getByRole("button", { name: "No, remove from this browser" }).click();
    await expect.poll(async () => (await storedLists(page))[LEFT_KEY]).toBeUndefined();
    expect(profile.favorites.size).toBe(200);
  });

  test(`the browser's storage full at the first sign-in at ${viewport.width}px: nothing changes, the menu says so, and signing out works`, async ({ page }) => {
    const profile = await mockSignIn(page, LISTS, false);
    profile.offered = [];
    await boot(page, viewport);
    await page.addInitScript((key) => {
      const setItem = Storage.prototype.setItem;
      Storage.prototype.setItem = function (k: string, value: string) {
        if (k === key) throw new DOMException("full", "QuotaExceededError");
        setItem.call(this, k, value);
      };
    }, LEFT_KEY);
    Object.assign(profile, { offered: ["google"], signedIn: true });
    const before = await storedLists(page);
    await page.reload();
    await ready(page);
    const menu = page.locator("#profile-menu");
    await expect(menu).toContainText("This browser's storage is full, so your account could not be opened here. Nothing was changed");
    await page.screenshot({ path: test.info().outputPath(`storage-full-${viewport.width}px.png`) });
    expect(await storedLists(page)).toEqual(before);
    expect(profile.favorites.size).toBe(0);
    await menu.getByRole("button", { name: "Sign out" }).click();
    await expect.poll(() => profile.signedIn).toBe(false);
    await expect(menu).toBeHidden();
    expect(await storedLists(page)).toEqual(before);
  });
}

test("another tab hearing that sign-in is on changes this one too", async ({ page, context }) => {
  const profile = await mockSignIn(page, LISTS, false);
  profile.offered = [];
  await boot(page, DESKTOP);
  await expect(favoritesButton(page)).toHaveText("★ Favorites (1) ▼");
  const other = await context.newPage();
  await other.route("**/other-tab", (route) => route.fulfill({ contentType: "text/html", body: "<!doctype html><title>t</title>" }));
  await other.goto("/other-tab");
  profile.offered = ["google"];
  await other.evaluate((key) => localStorage.setItem(key, "google"), OFFERED_KEY);
  await expect(accountButton(page)).toHaveAccessibleName("Sign in");
  await expect(favoritesButton(page)).toHaveText("★ Favorites ▼");
  await expect(page.locator(".flight-search-item")).toHaveCount(0);
});

test("signed in with the server failing on load: the lists stay, and a change is sent once it is back", async ({ page }) => {
  const profile: MockProfile = await mockSignIn(page, LISTS);
  profile.down = true;
  await boot(page, DESKTOP);
  await expect(accountButton(page)).toHaveAccessibleName("Account: signed in with Google");
  await expect(favoritesButton(page)).toHaveText("★ Favorites (1) ▼");
  await expect(page.locator(".flight-search-item")).toHaveCount(1);

  await openDossier(page);
  await favoriteToggle(page).click();
  await expect(favoriteToggle(page)).toHaveAttribute("aria-pressed", "true");
  expect(profile.favorites.size).toBe(1);

  profile.down = false;
  await page.evaluate(() => window.dispatchEvent(new Event("online")));
  await expect.poll(() => profile.favorites.size).toBe(2);
  await expect(favoritesButton(page)).toHaveText("★ Favorites (2) ▼");
});

test("signing out of an account that could not be read, once the server is back: the change is sent first", async ({ page }) => {
  const profile = await mockSignIn(page, LISTS);
  profile.down = true;
  await boot(page, DESKTOP);
  await openDossier(page);
  await favoriteToggle(page).click();
  await expect(favoriteToggle(page)).toHaveAttribute("aria-pressed", "true");

  profile.down = false;
  await signOut(page);
  await expect(accountButton(page)).toHaveAccessibleName("Sign in");
  expect(profile.favorites.size).toBe(2);
  expect(await storedLists(page)).toEqual({});
});

test("signing out with an unsent change asks first; only the named button drops it", async ({ page }) => {
  const profile = await mockSignIn(page, LISTS);
  await boot(page, DESKTOP);
  await expect(accountButton(page)).toHaveAccessibleName("Account: signed in with Google");
  await page.route("**/api/profile/favorite*", (route) => route.fulfill({ status: 503 }));
  await openDossier(page);
  await favoriteToggle(page).click();

  await signOut(page);
  await expect(unsavedView(page)).toContainText("Some changes are not saved to your account yet. Sign out and lose them?");
  await expect(unsavedView(page).getByRole("button", { name: "Stay signed in" })).toBeFocused();
  expect(profile.signedIn).toBe(true);
  await unsavedView(page).getByRole("button", { name: "Sign out and lose changes" }).click();
  await expect(accountButton(page)).toHaveAccessibleName("Sign in");
  expect(profile.signedIn).toBe(false);
  expect(await storedLists(page)).toEqual({});
});

test("signing out when the session is already dead asks too; only the named button drops the change", async ({ page }) => {
  const profile = await mockSignIn(page, LISTS);
  await boot(page, DESKTOP);
  await expect(accountButton(page)).toHaveAccessibleName("Account: signed in with Google");
  let writes = 0;
  await page.route("**/api/profile/favorite*", (route) => {
    writes++;
    return route.fulfill({ status: profile.signedIn ? 503 : 401 });
  });
  await openDossier(page);
  await favoriteToggle(page).click();
  await expect.poll(() => writes).toBe(1);
  profile.signedIn = false;

  await signOut(page);
  const view = unsavedView(page);
  await expect(view).toContainText("Session ended, some changes not saved.");
  expect((await storedLists(page))[LEFT_KEY]).toContain(target.icao24);
  await expect(view.getByRole("link", { name: "Continue with Google" })).toBeFocused();
  // Backing out agrees to nothing: the changes are kept for the next sign-in.
  await view.getByRole("button", { name: "Cancel" }).click();
  await expect(signInMenu(page).getByRole("button", { name: "Close" })).toBeFocused();
  await expect(signInMenu(page).getByRole("button")).toHaveCount(1);
  expect((await storedLists(page))[LEFT_KEY]).toContain(target.icao24);

  profile.signedIn = true;
  await page.reload();
  await ready(page);
  await page.getByRole("button", { name: "No, remove from this browser" }).click();
  await queueUnsent(page, profile.account);
  profile.signedIn = false;
  await signOut(page);
  await view.getByRole("button", { name: "Lose changes" }).click();
  await expect(page.locator("#profile-menu")).toBeHidden();
  expect(await storedLists(page)).toEqual({});
});

for (const viewport of [DESKTOP, PHONE]) {
  for (const answer of ["Add to this account", "No, remove from this browser"]) {
    test(`an unsent change from an expired session is asked about at ${viewport.width}px: ${answer}`, async ({ page }) => {
      const profile = await mockSignIn(page, LISTS);
      await boot(page, viewport);
      await openDossier(page);
      profile.signedIn = false;
      await favoriteToggle(page).click();

      await expect(accountButton(page)).toHaveAccessibleName("Sign in");
      await expect(favoriteToggle(page)).toHaveAttribute("aria-pressed", "false");
      const left = await storedLists(page);
      expect(Object.keys(left)).toEqual([LEFT_KEY]);
      expect(left[LEFT_KEY]).toContain(target.icao24);
      expect(left[LEFT_KEY]).not.toContain(AIRCRAFT.icao24);
      expect(left[LEFT_KEY]).not.toContain(WATCHED.flightNumber);

      // Someone else signs in on this browser.
      profile.signedIn = true;
      profile.favorites.clear();
      profile.watched.clear();
      await page.reload();
      await ready(page);
      const menu = page.getByRole("dialog", { name: "Signed in with Google" });
      await expect(menu).toContainText("Saved in this browser, but not in any account: 1 aircraft. It may be someone else's.");
      // Enter by reflex adds nothing, and the account's other actions stay within reach.
      await expect(menu.getByRole("button", { name: "Close" })).toBeFocused();
      await expect(menu.getByRole("link", { name: "Export my data" })).toBeInViewport();
      await expect(menu.getByRole("button", { name: "Delete account" })).toBeInViewport({ ratio: 1 });
      await page.screenshot({ path: test.info().outputPath(`leftovers-${viewport.width}px.png`) });
      expect(profile.favorites.size).toBe(0);

      await menu.getByRole("button", { name: answer }).click();
      await expect(menu).toBeHidden();
      // Set aside until the account has them.
      await expect.poll(() => page.evaluate((key) => localStorage.getItem(key), LEFT_KEY)).toBeNull();
      await expect.poll(() => [...profile.favorites.keys()]).toEqual(answer.startsWith("Add") ? [`aircraft|${target.icao24}`] : []);
      await favoritesButton(page).click();
      await expect(page.locator(".favorites-panel-item")).toHaveCount(profile.favorites.size);
    });
  }
}

const LEFT_AIRCRAFT = { icao24: "abc123", registration: "SE-LEF", callsign: "LEF1" };

/** Signed in with something an earlier session left, and the question about it showing. */
async function askedAboutLeftover(page: Page, viewport: { width: number; height: number }): Promise<{ profile: MockProfile; menu: Locator }> {
  const profile = await mockSignIn(page, LISTS);
  await page.addInitScript(
    ([key, value]) => {
      if (sessionStorage.getItem("seeded:left")) return;
      sessionStorage.setItem("seeded:left", "1");
      localStorage.setItem(key, value);
    },
    [LEFT_KEY, JSON.stringify({ favorites: [{ kind: "aircraft", itemKey: LEFT_AIRCRAFT.icao24, data: LEFT_AIRCRAFT }], watched: [{ flightNumber: "SK1", flightDate: "2026-11-08", airport: "ARN", label: null }] })],
  );
  await boot(page, viewport);
  const menu = page.getByRole("dialog", { name: "Signed in with Google" });
  await expect(menu).toContainText("not in any account: 1 aircraft, 1 watched flight.");
  return { profile, menu };
}

for (const viewport of [DESKTOP, PHONE]) {
  test(`favourites and watches changed while leftovers are being added at ${viewport.width}px all survive`, async ({ page }) => {
    const { profile, menu } = await askedAboutLeftover(page, viewport);
    let release = () => {};
    const held = new Promise<void>((resolve) => (release = resolve));
    let gets = 0;
    await page.route("**/api/profile", async (route) => {
      gets++;
      await held;
      return route.fallback();
    });
    await menu.getByRole("button", { name: "Add to this account" }).click();
    await expect(menu).toBeHidden();
    await expect.poll(() => gets).toBe(1);

    await openSearch(page);
    await page.route("**/api/schedule/search*", (route) => route.fulfill({ json: [{ ...SCHEDULE_ROW, flightNumber: "SK900" }] }));
    await (await searchFlight(page, "SK900", "SK900 ARN → LHR")).getByRole("button", { name: "Watch", exact: true }).click();
    if (isPhone(page)) await page.locator(".flight-search-panel-close").click();
    await openDossier(page);
    await favoriteToggle(page).click();
    await expect(favoriteToggle(page)).toHaveAttribute("aria-pressed", "true");
    release();

    await expect.poll(() => [...profile.favorites.keys()].sort()).toEqual([AIRCRAFT, target, LEFT_AIRCRAFT].map((a) => `aircraft|${a.icao24}`).sort());
    await expect.poll(() => [...profile.watched.keys()].map((key) => key.split("|")[0]).sort()).toEqual(["SK1", "SK527", "SK900"]);
    const lists = await storedLists(page);
    for (const a of [AIRCRAFT, target, LEFT_AIRCRAFT]) expect(lists[LIST_KEYS[0]]).toContain(a.icao24);
  });
}

for (const answer of ["a 409", "no answer"]) test(`leftovers that get ${answer} from the account stay set aside, the menu says so, and the server's lists still load`, async ({ page }) => {
  const { profile, menu } = await askedAboutLeftover(page, DESKTOP);
  await page.route("**/api/profile/merge", (route) => (answer === "a 409" ? route.fulfill({ status: 409 }) : route.abort()));
  await menu.getByRole("button", { name: "Add to this account" }).click();
  await expect(menu.getByRole("status")).toContainText("could not be added to your account");
  // Still there to be answered, and not among the account's own.
  await expect(menu).toContainText("not in any account: 1 aircraft, 1 watched flight.");
  expect(profile.favorites.size).toBe(1);
  const lists = await storedLists(page);
  expect(lists[LEFT_KEY]).toContain(LEFT_AIRCRAFT.icao24);
  expect(lists[LIST_KEYS[0]]).not.toContain(LEFT_AIRCRAFT.icao24);

  // Another device changes the account; the next load here shows it.
  profile.favorites.clear();
  profile.favorites.set(`aircraft|${target.icao24}`, { kind: "aircraft", itemKey: target.icao24, data: { ...AIRCRAFT, icao24: target.icao24 } });
  await page.reload();
  await ready(page);
  await expect(menu).toContainText("not in any account: 1 aircraft, 1 watched flight.");
  await expect.poll(async () => (await storedLists(page))[LIST_KEYS[0]]).toContain(target.icao24);
  expect((await storedLists(page))[LIST_KEYS[0]]).not.toContain(AIRCRAFT.icao24);

  await page.unroute("**/api/profile/merge");
  await menu.getByRole("button", { name: "Add to this account" }).click();
  await expect.poll(() => [...profile.favorites.keys()].sort()).toEqual([target, LEFT_AIRCRAFT].map((a) => `aircraft|${a.icao24}`).sort());
  await expect.poll(async () => (await storedLists(page))[LEFT_KEY]).toBeUndefined();
  await accountButton(page).click();
  await expect(menu).toContainText("Synced to your Google account");
  await expect(menu.locator(".profile-menu-status")).toBeEmpty();
});

test("adding leftovers does not bring back what was removed on another device", async ({ page }) => {
  const { profile, menu } = await askedAboutLeftover(page, DESKTOP);
  profile.favorites.clear();
  profile.watched.clear();
  await menu.getByRole("button", { name: "Add to this account" }).click();
  await expect.poll(() => profile.favorites.size).toBeGreaterThan(0);
  expect([...profile.favorites.keys()]).toEqual([`aircraft|${LEFT_AIRCRAFT.icao24}`]);
  expect([...profile.watched.keys()].map((key) => key.split("|")[0])).toEqual(["SK1"]);
  await expect(favoritesButton(page)).toHaveText("★ Favorites (1) ▼");
  expect((await storedLists(page))[LIST_KEYS[0]]).not.toContain(AIRCRAFT.icao24);
});

for (const viewport of [DESKTOP, PHONE]) {
  test(`a sync finishing while the account menu is open at ${viewport.width}px leaves the focus where it was`, async ({ page }) => {
    const { menu } = await askedAboutLeftover(page, viewport);
    const button = menu.getByRole("button", { name: "No, remove from this browser" });
    await button.focus();
    // Marks the elements, so that the check cannot pass before the menu was rebuilt.
    const rebuilt = async () => {
      await button.evaluate((el) => el.setAttribute("data-old", ""));
      await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true })));
      await expect(menu.locator("[data-old]")).toHaveCount(0);
    };
    await rebuilt();
    await expect(button).toBeFocused();

    // The control with the focus is gone after this one: the close button has it instead.
    await page.evaluate((key) => localStorage.removeItem(key), LEFT_KEY);
    await rebuilt();
    await expect(button).toHaveCount(0);
    await expect(menu.getByRole("button", { name: "Close" })).toBeFocused();
  });
}

test("dropping changes after the session died keeps what an earlier person left", async ({ page }) => {
  const { profile, menu } = await askedAboutLeftover(page, DESKTOP);
  await menu.getByRole("button", { name: "Close" }).click();
  let writes = 0;
  await page.route("**/api/profile/favorite*", (route) => {
    writes++;
    return route.fulfill({ status: profile.signedIn ? 503 : 401 });
  });
  await openDossier(page);
  await favoriteToggle(page).click();
  await expect.poll(() => writes).toBe(1);
  profile.signedIn = false;

  await signOut(page);
  await expect(unsavedView(page)).toContainText("Session ended, some changes not saved.");
  expect((await storedLists(page))[LEFT_KEY]).toContain(target.icao24);
  await unsavedView(page).getByRole("button", { name: "Lose changes" }).click();
  await expect(page.locator("#profile-menu")).toBeHidden();
  const lists = await storedLists(page);
  expect(Object.keys(lists)).toEqual([LEFT_KEY]);
  expect(lists[LEFT_KEY]).toContain(LEFT_AIRCRAFT.icao24);
  expect(lists[LEFT_KEY]).toContain("SK1");
  expect(lists[LEFT_KEY]).not.toContain(target.icao24);
});

test("signing out when somebody else has signed in since says so, and signs nobody out", async ({ page }) => {
  const profile = await mockSignIn(page, LISTS);
  await boot(page, DESKTOP);
  await expect(accountButton(page)).toHaveAccessibleName("Account: signed in with Google");
  profile.account = "tag-b";
  profile.favorites.clear();
  profile.watched.clear();
  await signOut(page);
  const menu = page.getByRole("dialog", { name: "Signed in with Google" });
  await expect(menu.getByRole("status")).toContainText("Somebody else has signed in here");
  expect(profile.signedIn).toBe(true);
  await expect(favoritesButton(page)).toHaveText("★ Favorites ▼");
});

/** In view, not just in the menu: that scrolls. */
async function expectMessage(menu: Locator, text: string): Promise<void> {
  await expect(menu.getByRole("status")).toContainText(text);
  await expect(menu.getByRole("status")).toBeInViewport({ ratio: 0.99 });
}

/** A change the server has not taken, as another tab leaves it: the open menu stays open. */
function queueUnsent(page: Page, account: string): Promise<void> {
  const body = { kind: "aircraft", itemKey: target.icao24, data: { ...AIRCRAFT, icao24: target.icao24 } };
  const write = { item: `favorite|aircraft|${target.icao24}`, method: "PUT", url: "/api/profile/favorite", body, account, id: `unsent-${account}` };
  return page.evaluate(([key, value]) => localStorage.setItem(key, value), [QUEUE_KEY, JSON.stringify([write])]);
}

for (const viewport of [PHONE, { width: 1280, height: 600 }, DESKTOP, { width: 1440, height: 900 }]) {
  const size = `${viewport.width}x${viewport.height}`;

  test(`every account menu message is in view at ${size} while leftovers are asked about`, async ({ page }) => {
    const { profile, menu } = await askedAboutLeftover(page, viewport);
    const failing = (route: Route) => route.fulfill({ status: 503 });
    const shot = (name: string) => page.screenshot({ path: test.info().outputPath(`${name}-${size}.png`) });

    await page.route("**/api/profile/merge", failing);
    await menu.getByRole("button", { name: "Add to this account" }).click();
    await expectMessage(menu, "could not be added to your account");
    await shot("not-added");
    await page.unroute("**/api/profile/merge");

    await page.route("**/api/auth/logout", failing);
    await menu.getByRole("button", { name: "Sign out" }).click();
    await expectMessage(menu, "Could not sign out. Try again.");
    await page.unroute("**/api/auth/logout");

    // Somebody else signs in while the question is showing: the answer counts for nobody.
    await page.route("**/api/profile/favorite", failing);
    await queueUnsent(page, profile.account);
    await menu.getByRole("button", { name: "Sign out" }).click();
    profile.account = "tag-b";
    await unsavedView(page).getByRole("button", { name: "Sign out and lose changes" }).click();
    await expectMessage(menu, "Somebody else has signed in here");
    await shot("changed");
    await expect.poll(() => page.evaluate(() => localStorage.getItem("flighttracker:profileAccount"))).toBe("tag-b");
    await expect(menu).toContainText("Synced to your Google account");
    await expectMessage(menu, "Somebody else has signed in here");
    expect(profile.signedIn).toBe(true);

    await page.route("**/api/profile", (route) => (route.request().method() === "DELETE" ? failing(route) : route.fallback()));
    await menu.getByRole("button", { name: "Delete account" }).click();
    const view = page.getByRole("dialog", { name: "Delete account?" });
    await expect(view.locator(".profile-menu-status")).toBeEmpty();
    await view.getByRole("button", { name: "Yes, delete my account" }).click();
    await expectMessage(view, "Could not delete the account. Try again.");
  });

  for (const flow of ["delete", "unsent", "ended"] as const) for (const left of [true, false]) {
    test(`the press that opens the confirm view confirms nothing at ${size} (${flow}${left ? ", leftovers asked about" : ""})`, async ({ browser, baseURL }) => {
      const context = await browser.newContext({ baseURL, hasTouch: true });
      const page = await context.newPage();
      const { profile, menu: asked } = await askedAboutLeftover(page, viewport);
      if (!left) {
        await asked.getByRole("button", { name: "No, remove from this browser" }).click();
        await expect(asked).toBeHidden();
      }
      const earlier = (await storedLists(page))[LEFT_KEY] ?? "";
      const sent: string[] = [];
      page.on("request", (r) => {
        if (r.method() === "DELETE" || r.url().endsWith("/api/auth/logout")) sent.push(`${r.method()} ${new URL(r.url()).pathname}`);
      });
      await page.route("**/api/profile/favorite", (route) => route.fulfill({ status: profile.signedIn ? 503 : 401 }));
      // "Continue with …" can lie where the button was. Going there loses nothing; a 204 keeps the page here to check that.
      await page.route("**/oauth2/authorization/*", (route) => route.fulfill({ status: 204 }));
      const menu = page.locator("#profile-menu");
      const opening = menu.getByRole("button", { name: flow === "delete" ? "Delete account" : "Sign out" });
      const view = flow === "delete" ? page.getByRole("dialog", { name: "Delete account?" }) : unsavedView(page);
      const safe = flow === "ended" ? view.getByRole("link", { name: "Continue with Google" }) : view.getByRole("button", { name: flow === "delete" ? "Cancel" : "Stay signed in" });
      const lose = view.getByRole("button", { name: { delete: "Yes, delete my account", unsent: "Sign out and lose changes", ended: "Lose changes" }[flow] });
      const kept = async () => (await storedLists(page))[flow === "ended" && !profile.signedIn ? LEFT_KEY : QUEUE_KEY] ?? "";

      /** The menu as it is before the press, with a change the server has not taken. */
      const prepare = async () => {
        profile.signedIn = true;
        // Only what was left at the start is an earlier person's.
        await page.evaluate(([key, value]) => (value ? localStorage.setItem(key, value) : localStorage.removeItem(key)), [LEFT_KEY, earlier]);
        await page.reload();
        await ready(page);
        await expect(accountButton(page)).toHaveAccessibleName("Account: signed in with Google");
        if (!(await menu.isVisible())) await accountButton(page).click();
        await expect(menu).toContainText("Synced to your Google account");
        await queueUnsent(page, profile.account);
        await opening.scrollIntoViewIfNeeded();
        if (flow === "ended") profile.signedIn = false;
      };
      const expectNothingLost = async () => {
        await page.waitForTimeout(200); // long enough for a wrong answer to be acted on
        expect(sent.filter((r) => flow === "delete" || !r.startsWith("DELETE"))).toEqual([]);
        expect(await kept()).toContain(target.icao24);
        await expect(menu).toBeVisible();
      };

      for (const press of ["double-click", "double tap", "tap, then tap the view", "held Enter"]) {
        await test.step(press, async () => {
          await prepare();
          const box = (await opening.boundingBox())!;
          // The corner nearest to the button that loses something.
          const x = box.x + box.width - 2;
          const y = box.y + box.height - 3;
          if (press === "double-click") await page.mouse.dblclick(x, y);
          else if (press === "held Enter") {
            await opening.focus();
            for (let i = 0; i < 15; i++) {
              await page.keyboard.down("Enter");
              await page.waitForTimeout(30); // the rate a held key repeats at
            }
            await page.keyboard.up("Enter");
          } else {
            await page.touchscreen.tap(x, y);
            if (press !== "double tap") {
              await expect(view).toBeVisible();
              // Nowhere on the button pressed is the one that loses something.
              const loseBox = (await lose.boundingBox())!;
              expect(loseBox.x).toBeGreaterThan(box.x + box.width);
              // Past the double-tap window, so that this is a press of its own on every machine.
              await page.waitForTimeout(700);
            }
            await page.touchscreen.tap(x, y);
          }
          await expectNothingLost();
          if (press === "double-click" || press === "held Enter") {
            await expect(safe).toBeFocused();
            await expect(lose).toBeInViewport({ ratio: 1 });
            await expect(view.getByRole("heading")).toBeInViewport({ ratio: 1 });
            expect(await menu.evaluate((el) => el.scrollTop)).toBe(0);
            if (press === "held Enter") await page.screenshot({ path: test.info().outputPath(`confirm-${flow}-${size}.png`) });
          }
        });
      }

      // Backing out goes to the top of the menu, with nothing agreed to.
      if (flow !== "ended") {
        await safe.click();
        await expect(menu.getByRole("button", { name: "Close" })).toBeFocused();
        await expect(menu.getByRole("button", { name: "Close" })).toBeInViewport({ ratio: 1 });
        await expectNothingLost();
        await opening.click();
      }
      await expect(lose).toBeVisible();
      await expectNothingLost();
      await lose.click();
      await expect(menu).toBeHidden();
      expect(profile.signedIn).toBe(false);
      expect(sent.filter((r) => !r.includes("/favorite"))).toEqual({ delete: ["DELETE /api/profile"], unsent: ["POST /api/auth/logout"], ended: [] }[flow]);
      const lists = await storedLists(page);
      expect(Object.keys(lists)).toEqual(left ? [LEFT_KEY] : []);
      expect(lists[LEFT_KEY] ?? "").not.toContain(target.icao24);
      await context.close();
    });
  }
}

test("after somebody else turned out to be signed in, signing out asks again before dropping changes", async ({ page }) => {
  const profile = await mockSignIn(page, LISTS);
  await boot(page, DESKTOP);
  await expect(accountButton(page)).toHaveAccessibleName("Account: signed in with Google");
  await page.route("**/api/profile/favorite", (route) => route.fulfill({ status: 503 }));
  await queueUnsent(page, "tag-a");
  await signOut(page);
  const menu = page.getByRole("dialog", { name: "Signed in with Google" });
  await expect(unsavedView(page)).toContainText("Some changes are not saved to your account yet.");

  profile.account = "tag-b";
  await unsavedView(page).getByRole("button", { name: "Sign out and lose changes" }).click();
  await expectMessage(menu, "Somebody else has signed in here");
  // The page shows B's session, and so does a change made in it.
  await expect.poll(() => page.evaluate(() => localStorage.getItem("flighttracker:profileAccount"))).toBe("tag-b");
  await expect(menu).toContainText("Saved in this browser, but not in any account");
  await queueUnsent(page, "tag-b");
  await menu.getByRole("button", { name: "Sign out" }).click();
  await expect(unsavedView(page)).toContainText("Some changes are not saved to your account yet.");
  expect(profile.signedIn).toBe(true);
  expect((await storedLists(page))[QUEUE_KEY]).toContain("unsent-tag-b");
});

for (const [then, ends] of [["somebody else signs in", false], ["the session ends", true]] as const) {
  test(`signing out asks again when ${then} and a background sync notices`, async ({ page }) => {
    const profile = await mockSignIn(page, LISTS);
    await boot(page, DESKTOP);
    await expect(accountButton(page)).toHaveAccessibleName("Account: signed in with Google");
    await page.route("**/api/profile/favorite", (route) => route.fulfill({ status: 503 }));
    await queueUnsent(page, "tag-a");
    await signOut(page);
    const menu = page.locator("#profile-menu");
    await expect(unsavedView(page)).toBeVisible();

    const sync = () => page.evaluate(() => window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true })));
    if (ends) {
      profile.signedIn = false;
      await sync();
      await expect(menu).toContainText("Continue with Google");
      // Nothing was agreed about what the ended session left, and it is kept.
      await expect(signInMenu(page)).toBeVisible();
      await expect(menu.getByRole("button", { name: /Sign out|Lose/ })).toHaveCount(0);
      expect((await storedLists(page))[LEFT_KEY]).toContain(target.icao24);
      profile.signedIn = true;
    }
    profile.account = "tag-b";
    await sync();
    await expect.poll(() => page.evaluate(() => localStorage.getItem("flighttracker:profileAccount"))).toBe("tag-b");
    await expect(menu).toContainText("Signed in with Google");
    await expect(menu.getByRole("button", { name: "Close" })).toBeFocused();
    await expect(menu.getByRole("button", { name: "Sign out and lose changes" })).toHaveCount(0);

    await queueUnsent(page, "tag-b");
    await menu.getByRole("button", { name: "Sign out" }).click();
    await expect(unsavedView(page)).toBeVisible();
    expect(profile.signedIn).toBe(true);
    expect((await storedLists(page))[QUEUE_KEY]).toContain("unsent-tag-b");
  });
}

for (const ends of [false, true]) {
  test(`the question about deleting the account goes away when a background sync finds ${ends ? "the session ended" : "somebody else signed in"}`, async ({ page }) => {
    const profile = await mockSignIn(page, LISTS);
    await boot(page, DESKTOP);
    await expect(accountButton(page)).toHaveAccessibleName("Account: signed in with Google");
    await accountButton(page).click();
    await page.getByRole("button", { name: "Delete account" }).click();
    const view = page.getByRole("dialog", { name: "Delete account?" });
    await expect(view).toBeVisible();
    if (ends) profile.signedIn = false;
    else profile.account = "tag-b";
    await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true })));
    const menu = page.getByRole("dialog", { name: ends ? "Sign in" : "Signed in with Google" });
    await expect(menu).toBeVisible();
    await expect(menu.getByRole("button", { name: "Close" })).toBeFocused();
    await expect(menu.getByRole("button", { name: "Yes, delete my account" })).toHaveCount(0);
  });
}

test("a favourite added in another tab survives a change in this one", async ({ page, context }) => {
  const profile = await mockSignIn(page, LISTS);
  await boot(page, DESKTOP);
  await openDossier(page);
  await expect(favoritesButton(page)).toHaveText("★ Favorites (1) ▼");
  const other = await context.newPage();
  await other.route("**/other-tab", (route) => route.fulfill({ contentType: "text/html", body: "<!doctype html><title>t</title>" }));
  await other.goto("/other-tab");
  await other.evaluate(([key, value]) => localStorage.setItem(key, value), [LIST_KEYS[0], JSON.stringify([AIRCRAFT, LEFT_AIRCRAFT])]);
  profile.favorites.set(`aircraft|${LEFT_AIRCRAFT.icao24}`, { kind: "aircraft", itemKey: LEFT_AIRCRAFT.icao24, data: LEFT_AIRCRAFT });

  await expect(favoritesButton(page)).toHaveText("★ Favorites (2) ▼");
  await favoriteToggle(page).click();
  await expect.poll(() => profile.favorites.size).toBe(3);
  await expect(favoritesButton(page)).toHaveText("★ Favorites (3) ▼");
});

test("adding leftovers that is never answered is given up on, and they stay set aside", async ({ page }) => {
  await page.clock.install();
  const { profile, menu } = await askedAboutLeftover(page, DESKTOP);
  let merges = 0;
  await page.route("**/api/profile/merge", () => void merges++); // never answered
  await menu.getByRole("button", { name: "Add to this account" }).click();
  await expect.poll(() => merges).toBe(1);
  await page.clock.fastForward(10_000);
  await expectMessage(menu, "could not be added to your account");
  await expect(favoritesButton(page)).toHaveText("★ Favorites (1) ▼");
  await expect(page.locator(".flight-search-item")).toHaveCount(1);
  expect((await storedLists(page))[LEFT_KEY]).toContain(LEFT_AIRCRAFT.icao24);
  expect(profile.favorites.size).toBe(1);
});

test("signing out in one tab signs out the other", async ({ page, context }) => {
  await mockSignIn(page, LISTS);
  await boot(page, DESKTOP);
  await expect(accountButton(page)).toHaveAccessibleName("Account: signed in with Google");
  // What another tab's sign-out leaves behind; a blank page on the same origin is enough of a tab.
  const other = await context.newPage();
  await other.route("**/other-tab", (route) => route.fulfill({ contentType: "text/html", body: "<!doctype html><title>t</title>" }));
  await other.goto("/other-tab");
  await other.evaluate((keys) => {
    for (const key of keys) localStorage.setItem(key, "[]");
    localStorage.removeItem("flighttracker:profileSession");
  }, LIST_KEYS);

  await expect(accountButton(page)).toHaveAccessibleName("Sign in");
  await expect(favoritesButton(page)).toHaveText("★ Favorites ▼");
  await expect(page.locator(".flight-search-item")).toHaveCount(0);
});
