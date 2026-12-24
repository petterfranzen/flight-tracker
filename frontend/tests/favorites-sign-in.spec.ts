import { expect, test, type Locator, type Page, type Route } from "@playwright/test";
import { LIVE_FIXTURE, mockFlightApi, mockSignIn, renderedWatchedAirports, searchFlight, waitForMapReady, type MockProfile, type ProfileLists } from "./helpers";
import { cookieNameFor } from "../src/persist";

// Favourites and watched flights belong to a signed-in profile (section9-hq
// #575). Signed out, their controls ask to sign in and save nothing; with no
// sign-in available they are hidden; a failing server never signs anyone out.

// Each test boots the map, some of them twice, under software WebGL.
test.setTimeout(60_000);

const DESKTOP = { width: 1280, height: 800 };
const PHONE = { width: 390, height: 844 };

const LIST_KEYS = ["flighttracker:favoriteAircraft", "flighttracker:favoriteRoutes", "flighttracker:watchedFlights"];
const QUEUE_KEY = "flighttracker:profileQueue";
const LEFT_KEY = "flighttracker:profileLeft";
const NOTIFY_KEY = "flighttracker:watchNotify";

const target = LIVE_FIXTURE.find((p) => p.icao24 === "4aad15")!;
const AIRCRAFT = { icao24: "4ca7b5", registration: "EI-DEF", callsign: "RYR1" };
const WATCHED = { flightNumber: "SK527", date: "2026-11-07", airport: "ARN", label: "ARN → LHR" };
const LISTS: ProfileLists = { aircraft: [AIRCRAFT], watched: [WATCHED] };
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

  test(`sign-in off at ${size}: favourites and watching are hidden, and lists already here stay stored`, async ({ page }) => {
    // Seeded as signed out, then the providers endpoint says disabled.
    await mockSignIn(page, LISTS, false);
    await page.setViewportSize(viewport);
    await mockFlightApi(page);
    await page.route("**/api/auth/providers", (route) => route.fulfill({ json: { enabled: false } }));
    await expectHidden(page);
    expect(Object.keys(await storedLists(page))).toEqual(expect.arrayContaining([LIST_KEYS[0], LIST_KEYS[2]]));
  });

  test(`providers failing at ${size} with no known session: hidden too`, async ({ page }) => {
    (await mockSignIn(page, {}, false)).down = true;
    await page.setViewportSize(viewport);
    await mockFlightApi(page);
    await expectHidden(page);
  });

  /** Opens the app and looks for every favourite and watch control. */
  async function expectHidden(page: Page): Promise<void> {
    await page.route("**/api/schedule/search*", (route) => route.fulfill({ json: [SCHEDULE_ROW] }));
    const answered = page.waitForResponse("**/api/auth/providers");
    await page.goto("/");
    await answered;
    await ready(page);
    await expect(page.locator(".favorites-panel")).toBeHidden();
    await expect(page.locator(".dock").getByRole("button", { name: "Favorites" })).toHaveCount(0);
    await expect(accountButton(page)).toHaveCount(0);

    await openSearch(page);
    await searchFlight(page, "SK527", "SK527 ARN → LHR");
    await expect(page.locator(".flight-search-watch, .flight-search-item, .flight-search-signin")).toHaveCount(0);
    if (isPhone(page)) await page.locator(".flight-search-panel-close").click();
    await openDossier(page);
    await expect(page.locator(".details-panel-favorite-toggle, .details-panel-favorite-hint")).toHaveCount(0);
  }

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
  });
}

test("lists saved before sign-in was needed stay unseen when signed out, then merge at the first sign-in", async ({ page }) => {
  const profile = await mockSignIn(page, LISTS, false);
  await boot(page, DESKTOP);
  await expect(accountButton(page)).toHaveAccessibleName("Sign in");
  await expect(favoritesButton(page)).toHaveText("★ Favorites ▼");
  await expect(page.locator(".flight-search-item")).toHaveCount(0);
  expect((await storedLists(page))[LIST_KEYS[0]]).toContain(AIRCRAFT.icao24);

  // The provider redirects back to "/" with a session.
  profile.signedIn = true;
  await page.reload();
  await ready(page);
  await expect(favoritesButton(page)).toHaveText("★ Favorites (1) ▼");
  // Its schedule row is looked up at once, not a minute later.
  await expect(page.locator(".flight-search-item")).toContainText("gate F58");
  expect([profile.favorites.size, profile.watched.size]).toEqual([1, 1]);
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

test("signing out with an unsent change warns first; the second try drops it", async ({ page }) => {
  const profile = await mockSignIn(page, LISTS);
  await boot(page, DESKTOP);
  await expect(accountButton(page)).toHaveAccessibleName("Account: signed in with Google");
  await page.route("**/api/profile/favorite*", (route) => route.fulfill({ status: 503 }));
  await openDossier(page);
  await favoriteToggle(page).click();

  await signOut(page);
  const menu = page.getByRole("dialog", { name: "Signed in with Google" });
  await expect(menu).toContainText("Some changes are not saved to your account yet.");
  expect(profile.signedIn).toBe(true);
  await menu.getByRole("button", { name: "Sign out" }).click();
  await expect(accountButton(page)).toHaveAccessibleName("Sign in");
  expect(profile.signedIn).toBe(false);
  expect(await storedLists(page)).toEqual({});
});

test("signing out when the session is already dead warns too; the second try drops the change", async ({ page }) => {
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
  const menu = signInMenu(page);
  await expect(menu).toContainText("Your session had ended before some changes were saved.");
  expect((await storedLists(page))[LEFT_KEY]).toContain(target.icao24);
  await expect(menu.getByRole("button", { name: "Sign out" })).toBeFocused();
  await menu.getByRole("button", { name: "Sign out" }).click();
  await expect(menu).toBeHidden();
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
      await expect(menu).toContainText("1 favourite or watched flight left from an earlier sign-in");
      await expect(menu).toContainText("may be someone else's");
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
  await expect(menu).toContainText("2 favourites or watched flights left");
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
  await expect(menu).toContainText("2 favourites or watched flights left");
  expect(profile.favorites.size).toBe(1);
  const lists = await storedLists(page);
  expect(lists[LEFT_KEY]).toContain(LEFT_AIRCRAFT.icao24);
  expect(lists[LIST_KEYS[0]]).not.toContain(LEFT_AIRCRAFT.icao24);

  // Another device changes the account; the next load here shows it.
  profile.favorites.clear();
  profile.favorites.set(`aircraft|${target.icao24}`, { kind: "aircraft", itemKey: target.icao24, data: { ...AIRCRAFT, icao24: target.icao24 } });
  await page.reload();
  await ready(page);
  await expect(menu).toContainText("2 favourites or watched flights left");
  await expect.poll(async () => (await storedLists(page))[LIST_KEYS[0]]).toContain(target.icao24);
  expect((await storedLists(page))[LIST_KEYS[0]]).not.toContain(AIRCRAFT.icao24);

  await page.unroute("**/api/profile/merge");
  await menu.getByRole("button", { name: "Add to this account" }).click();
  await expect.poll(() => [...profile.favorites.keys()].sort()).toEqual([target, LEFT_AIRCRAFT].map((a) => `aircraft|${a.icao24}`).sort());
  await expect.poll(async () => (await storedLists(page))[LEFT_KEY]).toBeUndefined();
  await accountButton(page).click();
  await expect(menu).toContainText("Synced to your Google account");
  await expect(menu.locator(".profile-menu-status")).toHaveText(["", ""]);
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

test("signing out twice after the session died keeps what an earlier person left", async ({ page }) => {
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
  await expect(signInMenu(page)).toContainText("Your session had ended before some changes were saved.");
  expect((await storedLists(page))[LEFT_KEY]).toContain(target.icao24);
  await signInMenu(page).getByRole("button", { name: "Sign out" }).click();
  await expect(signInMenu(page)).toBeHidden();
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

    await page.route("**/api/auth/logout", failing);
    await menu.getByRole("button", { name: "Sign out" }).click();
    await expectMessage(menu, "Could not sign out. Try again.");
    await page.unroute("**/api/auth/logout");

    await page.route("**/api/profile/favorite", failing);
    await queueUnsent(page, profile.account);
    await menu.getByRole("button", { name: "Sign out" }).click();
    await expectMessage(menu, "Some changes are not saved to your account yet.");
    await shot("unsent");
    // Still there after a sync has rebuilt the menu.
    await menu.getByRole("button", { name: "Sign out" }).evaluate((el) => el.setAttribute("data-old", ""));
    await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true })));
    await expect(menu.locator("[data-old]")).toHaveCount(0);
    await expectMessage(menu, "Some changes are not saved to your account yet.");

    profile.account = "tag-b";
    await menu.getByRole("button", { name: "Sign out" }).click();
    await expectMessage(menu, "Somebody else has signed in here");

    await page.route("**/api/profile", (route) => (route.request().method() === "DELETE" ? failing(route) : route.fallback()));
    await menu.getByRole("button", { name: "Delete account" }).click();
    await menu.getByRole("button", { name: "Yes, delete my account" }).click();
    await expectMessage(menu, "Could not delete the account. Try again.");
  });

  for (const [left, ends] of [[true, "unsent"], [false, "unsent"], [true, "ended"], [false, "ended"], [true, "changed"], [true, "failed"]] as const) {
    test(`a second press where Sign out was drops nothing at ${size} (${ends}${left ? ", leftovers asked about" : ""})`, async ({ page }) => {
      const answer = {
        unsent: "Some changes are not saved to your account yet.",
        ended: "Your session had ended before some changes were saved.",
        changed: "Somebody else has signed in here",
        failed: "Could not sign out. Try again.",
      }[ends];
      const { profile, menu: asked } = await askedAboutLeftover(page, viewport);
      if (!left) {
        await asked.getByRole("button", { name: "No, remove from this browser" }).click();
        await expect(asked).toBeHidden();
      }
      await page.route("**/api/profile/favorite", (route) => route.fulfill({ status: profile.signedIn ? 503 : 401 }));
      await page.route("**/api/auth/logout", (route) => (ends === "failed" ? route.fulfill({ status: 503 }) : route.fallback()));
      const menu = page.locator("#profile-menu");
      const button = menu.getByRole("button", { name: "Sign out" });

      for (const part of [0, 0.5, 1]) {
        profile.signedIn = true;
        profile.account = "tag-a";
        await page.reload();
        await ready(page);
        await expect(accountButton(page)).toHaveAccessibleName("Account: signed in with Google");
        if (!(await menu.isVisible())) await accountButton(page).click();
        await expect(menu).toContainText("Synced to your Google account");
        if (ends === "unsent" || ends === "ended") await queueUnsent(page, "tag-a");
        await button.scrollIntoViewIfNeeded();
        const box = (await button.boundingBox())!;
        const point = { x: box.x + 40, y: box.y + 1 + part * (box.height - 2) };
        if (ends === "ended") profile.signedIn = false;
        if (ends === "changed") profile.account = "tag-b";
        await page.mouse.click(point.x, point.y);
        await expectMessage(menu, answer);
        if (part === 0) await page.screenshot({ path: test.info().outputPath(`press-${ends}-${left}-${size}.png`) });
        const hit = await page.evaluate(({ x, y }) => document.elementFromPoint(x, y)?.closest("a, button, [role=status]")?.textContent ?? "", point);
        expect(hit).toContain(answer);
        // The other account's lists are still on their way: they must not move the answer either.
        if (ends === "changed") {
          await expect.poll(() => page.evaluate(() => localStorage.getItem("flighttracker:profileAccount"))).toBe("tag-b");
          await expect(menu).toContainText("Synced to your Google account");
          expect(await page.evaluate(({ x, y }) => document.elementFromPoint(x, y)?.textContent, point)).toContain(answer);
        }
        const before = await storedLists(page);
        await page.mouse.click(point.x, point.y);
        await page.waitForTimeout(200);
        await expectMessage(menu, answer);
        expect(await storedLists(page)).toEqual(before);
        expect(profile.signedIn).toBe(ends !== "ended");
      }
    });
  }

  test(`lists here that the account has not taken yet are mentioned whenever the menu opens at ${size}`, async ({ page }) => {
    const profile = await mockSignIn(page, LISTS, false);
    profile.signedIn = true;
    await page.addInitScript(([key, value]) => localStorage.setItem(key, value), [LEFT_KEY, JSON.stringify({ favorites: [{ kind: "aircraft", itemKey: LEFT_AIRCRAFT.icao24, data: LEFT_AIRCRAFT }], watched: [] })]);
    await page.route("**/api/profile/merge", (route) => route.fulfill({ status: 409 }));
    await boot(page, viewport);
    const menu = page.getByRole("dialog", { name: "Signed in with Google" });
    await expect(menu).toContainText("1 favourite or watched flight left");
    for (let i = 0; i < 2; i++) {
      await menu.getByRole("button", { name: "Close" }).click();
      await expect(menu).toBeHidden();
      await accountButton(page).click();
      await expectMessage(menu, "not saved to your account yet. They stay in this browser and are tried again");
      await expect(menu).not.toContainText("Synced to your Google account");
    }
    expect(profile.favorites.size).toBe(0);
    expect((await storedLists(page))[LIST_KEYS[0]]).toContain(AIRCRAFT.icao24);

    // The next load tries again.
    await page.unroute("**/api/profile/merge");
    await page.reload();
    await ready(page);
    await expect.poll(() => [...profile.favorites.keys()]).toEqual([`aircraft|${AIRCRAFT.icao24}`]);
    await expect(menu).toContainText("Synced to your Google account");
    await menu.getByRole("button", { name: "Close" }).click();
    await accountButton(page).click();
    await expect(menu.locator(".profile-menu-status")).toHaveText(["", ""]);
  });
}

test("after somebody else turned out to be signed in, signing out asks again before dropping changes", async ({ page }) => {
  const profile = await mockSignIn(page, LISTS);
  await boot(page, DESKTOP);
  await expect(accountButton(page)).toHaveAccessibleName("Account: signed in with Google");
  await page.route("**/api/profile/favorite", (route) => route.fulfill({ status: 503 }));
  await queueUnsent(page, "tag-a");
  await signOut(page);
  const menu = page.getByRole("dialog", { name: "Signed in with Google" });
  await expectMessage(menu, "Some changes are not saved to your account yet.");

  profile.account = "tag-b";
  await menu.getByRole("button", { name: "Sign out" }).click();
  await expectMessage(menu, "Somebody else has signed in here");
  // The page shows B's session, and so does a change made in it.
  await expect.poll(() => page.evaluate(() => localStorage.getItem("flighttracker:profileAccount"))).toBe("tag-b");
  await expect(menu).toContainText("left from an earlier sign-in");
  await queueUnsent(page, "tag-b");
  await menu.getByRole("button", { name: "Sign out" }).click();
  await expectMessage(menu, "Some changes are not saved to your account yet.");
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
    await expectMessage(menu, "Some changes are not saved to your account yet.");

    const sync = () => page.evaluate(() => window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true })));
    if (ends) {
      profile.signedIn = false;
      await sync();
      await expect(menu).toContainText("Continue with Google");
      // Nothing was agreed about what the ended session left, and it is kept.
      await expect(menu.getByRole("button", { name: "Sign out" })).toHaveCount(0);
      await expect(menu).not.toContainText("sign out again");
      expect((await storedLists(page))[LEFT_KEY]).toContain(target.icao24);
      profile.signedIn = true;
    }
    profile.account = "tag-b";
    await sync();
    await expect.poll(() => page.evaluate(() => localStorage.getItem("flighttracker:profileAccount"))).toBe("tag-b");
    await expect(menu).toContainText("Signed in with Google");
    await expect(menu).not.toContainText("sign out again to lose them");

    await queueUnsent(page, "tag-b");
    await menu.getByRole("button", { name: "Sign out" }).click();
    await expectMessage(menu, "Some changes are not saved to your account yet.");
    expect(profile.signedIn).toBe(true);
    expect((await storedLists(page))[QUEUE_KEY]).toContain("unsent-tag-b");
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

test("a first merge that is never answered is given up on, and the controls show", async ({ page }) => {
  await page.clock.install();
  const profile = await mockSignIn(page, LISTS, false);
  profile.signedIn = true;
  let merges = 0;
  await page.route("**/api/profile/merge", () => void merges++); // never answered
  await boot(page, DESKTOP);
  await expect.poll(() => merges).toBe(1);
  await page.clock.fastForward(10_000);
  await expect(accountButton(page)).toHaveAccessibleName("Account: signed in with Google");
  await expect(favoritesButton(page)).toHaveText("★ Favorites (1) ▼");
  await expect(page.locator(".flight-search-item")).toHaveCount(1);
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
