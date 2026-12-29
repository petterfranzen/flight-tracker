import { expect, test, type BrowserContext, type Page, type Route } from "@playwright/test";
import { mockFlightApi, mockSignIn, waitForMapReady } from "./helpers";

// Two people, A and B, use the same browser one after the other. Nothing of
// A's favourites or watched flights may reach B, on screen, in localStorage or
// in B's account: with requests still unanswered, and with two tabs open.
// Most drive src/profile.ts on a blank page of the dev server, against one
// fake server that every tab of the browser shares.

const AIRCRAFT_KEY = "flighttracker:favoriteAircraft";
const WATCHED_KEY = "flighttracker:watchedFlights";
const NOTIFY_KEY = "flighttracker:watchNotify";
const LEFT_KEY = "flighttracker:profileLeft";
const QUEUE_KEY = "flighttracker:profileQueue";

type User = "a" | "b";
const PLANE: Record<User | "new", { icao24: string; registration: string; callsign: string }> = {
  a: { icao24: "aaaaaa", registration: "SE-AAA", callsign: "AAA1" },
  b: { icao24: "bbbbbb", registration: "SE-BBB", callsign: "BBB1" },
  new: { icao24: "cccccc", registration: "SE-CCC", callsign: "CCC1" },
};
const WATCHED = { flightNumber: "SK1", flightDate: "2026-12-01", airport: "ARN", label: "ARN → LHR" };

interface Held {
  method: string;
  path: string;
  /** Answers as the server decided when the request came in. */
  answer: () => Promise<void>;
}

/** Sessions and accounts as the server has them, shared by every tab. */
class Server {
  session: User | null = "a";
  down = false;
  favorites: Record<User, Map<string, unknown>> = { a: new Map([["aaaaaa", PLANE.a]]), b: new Map([["bbbbbb", PLANE.b]]) };
  /** Requests ("GET /api/profile") to hold back, decided but not answered. */
  hold: string | null = null;
  held: Held[] = [];

  async route(context: BrowserContext): Promise<void> {
    await context.route("**/tab", (route) => route.fulfill({ contentType: "text/html", body: "<!doctype html><title>t</title>" }));
    await context.route(/\/api\/(profile|auth\/logout)/, (route) => this.handle(route));
  }

  keys(user: User): string[] {
    return [...this.favorites[user].keys()].sort();
  }

  private async handle(route: Route): Promise<void> {
    const request = route.request();
    const method = request.method();
    const path = new URL(request.url()).pathname;
    const answer = this.decide(route);
    if (this.hold !== `${method} ${path}`) return answer();
    this.held.push({ method, path, answer });
  }

  private decide(route: Route): () => Promise<void> {
    const request = route.request();
    const method = request.method();
    const { pathname, searchParams } = new URL(request.url());
    const status = (code: number) => () => route.fulfill({ status: code });
    if (this.down) return status(503);
    const user = this.session;
    if (!user) return status(401);
    const meantFor = request.headers()["x-profile-account"];
    if (meantFor && meantFor !== `tag-${user}`) return status(412);
    if (pathname === "/api/auth/logout") {
      this.session = null;
      return status(204);
    }
    const mine = this.favorites[user];
    if (method === "DELETE" && pathname === "/api/profile") {
      mine.clear();
      this.session = null;
      return status(204);
    }
    if (pathname === "/api/profile/merge") {
      for (const f of request.postDataJSON().favorites) mine.set(f.itemKey, f.data);
    } else if (pathname === "/api/profile/favorite") {
      if (method === "PUT") mine.set(request.postDataJSON().itemKey, request.postDataJSON().data);
      else mine.delete(searchParams.get("itemKey")!);
      return status(method === "PUT" ? 200 : 204);
    }
    const favorites = [...mine].map(([itemKey, data]) => ({ kind: "aircraft", itemKey, data }));
    const json = { provider: "google", account: `tag-${user}`, favorites, watched: user === "a" ? [WATCHED] : [] };
    return () => route.fulfill({ json });
  }
}

/* eslint-disable @typescript-eslint/no-explicit-any */

/** A tab with the profile module loaded; `init` runs initProfile() as the app does on load. */
async function openTab(context: BrowserContext, init = true): Promise<Page> {
  const page = await context.newPage();
  await page.goto("/tab");
  await page.evaluate(() => localStorage.setItem("flighttracker:signInOffered", "google"));
  await page.addScriptTag({
    type: "module",
    content: `
      import * as profile from "/src/profile.ts";
      import * as favorites from "/src/favorites.ts";
      window.__t = { profile, favorites };
      profile.followOtherTabs();
      // The app renders from its own copy of the lists, read again on every change.
      window.__shown = () => (profile.isSignedIn() ? window.__list.map((a) => a.icao24) : null);
      const read = () => { window.__list = favorites.loadFavoriteAircraft(); };
      profile.onProfileChange(read);
      read();`,
  });
  await page.waitForFunction(() => "__shown" in window);
  if (init) await start(page);
  return page;
}

const start = (page: Page): Promise<boolean> => page.evaluate(() => (window as any).__t.profile.initProfile());
/** What the tab shows: the favourite planes, or null when signed out. */
const shown = (page: Page): Promise<string[] | null> => page.evaluate(() => (window as any).__shown());
const signOut = (page: Page): Promise<string> => page.evaluate(() => (window as any).__t.profile.signOutRemote());

/** Toggles a favourite the way the app does: from its own copy of the list. */
function toggle(page: Page, plane: unknown): Promise<void> {
  return page.evaluate((p) => {
    const w = window as any;
    w.__list = w.__t.favorites.toggleFavoriteAircraft(w.__list, p);
  }, plane);
}

/** Everything the app stores in this browser, as one string. */
const everythingStored = (page: Page): Promise<string> => page.evaluate(() => JSON.stringify({ ...localStorage }) + document.cookie);
const stored = (page: Page, key: string): Promise<string | null> => page.evaluate((k) => localStorage.getItem(k), key);

/** B is signed in, in this tab, and nothing of A's is anywhere. */
async function expectOnlyB(server: Server, page: Page): Promise<void> {
  await expect.poll(() => shown(page)).toEqual(["bbbbbb"]);
  const all = await everythingStored(page);
  expect(all).not.toContain("aaaaaa");
  expect(all).not.toContain("SK1");
  expect(server.keys("b")).toEqual(["bbbbbb"]);
}

test("A signs out and B signs in: B has only B's lists, and A's are back when A is", async ({ context }) => {
  const server = new Server();
  await server.route(context);
  const page = await openTab(context);
  expect(await shown(page)).toEqual(["aaaaaa"]);
  expect(await stored(page, WATCHED_KEY)).toContain("SK1");
  await page.evaluate((key) => localStorage.setItem(key, JSON.stringify({ "SK1|2026-12-01|ARN": { enabled: true } })), NOTIFY_KEY);

  expect(await signOut(page)).toBe("done");
  expect(await everythingStored(page)).not.toMatch(/aaaaaa|SK1/);
  server.session = "b";
  const b = await openTab(context);
  await expectOnlyB(server, b);
  // The first tab was left open: it is B's now too.
  await expectOnlyB(server, page);

  expect(await signOut(b)).toBe("done");
  server.session = "a";
  await start(page);
  expect(await shown(page)).toEqual(["aaaaaa"]);
  expect(server.keys("a")).toEqual(["aaaaaa"]);
});

test("GET /api/profile for A, answered after B signed in from another tab, is not used", async ({ context }) => {
  const server = new Server();
  await server.route(context);
  server.hold = "GET /api/profile";
  const old = await openTab(context, false);
  const starting = start(old);
  await expect.poll(() => server.held.length).toBe(1);
  server.hold = null;

  const other = await openTab(context);
  expect(await shown(other)).toEqual(["aaaaaa"]);
  expect(await signOut(other)).toBe("done");
  server.session = "b";
  await start(other);
  await server.held[0].answer();
  await starting;
  await expectOnlyB(server, old);
  await expectOnlyB(server, other);
});

test("leftovers added to A's account, answered after B signed in from another tab: none of A's lists reach B", async ({ context }) => {
  const server = new Server();
  await server.route(context);
  const old = await openTab(context, false);
  await old.evaluate(([key, value]) => localStorage.setItem(key, value), [AIRCRAFT_KEY, JSON.stringify([PLANE.new])]); // from before sign-in
  await start(old);
  expect(await shown(old)).toEqual(["aaaaaa"]);
  server.hold = "POST /api/profile/merge";
  const adding = old.evaluate(() => (window as any).__t.profile.takeLeftovers(true));
  await expect.poll(() => server.held.length).toBe(1);
  server.hold = null;

  const other = await openTab(context);
  expect(await signOut(other)).toBe("done");
  server.session = "b";
  await start(other);
  await server.held[0].answer();
  await adding;
  await expectOnlyB(server, old);
  await expectOnlyB(server, other);
  expect(server.keys("a")).toEqual(["aaaaaa", "cccccc"]);
});

test("a GET for A answered after A signed out in another tab does not bring A back", async ({ context }) => {
  const server = new Server();
  await server.route(context);
  server.hold = "GET /api/profile";
  const old = await openTab(context, false);
  const starting = start(old);
  await expect.poll(() => server.held.length).toBe(1);
  server.hold = null;
  const other = await openTab(context);
  expect(await signOut(other)).toBe("done");
  await server.held[0].answer();
  expect(await starting).toBe(false);
  expect(await shown(old)).toBeNull();
  expect(await everythingStored(old)).not.toMatch(/aaaaaa|SK1/);
});

test("a 401 for A's session, answered after B signed in, does not sign B out", async ({ context }) => {
  const server = new Server();
  await server.route(context);
  const old = await openTab(context);
  server.session = null; // A's session ends on the server
  server.hold = "GET /api/profile";
  const starting = start(old);
  await expect.poll(() => server.held.length).toBe(1);
  server.hold = null;
  server.session = "b";
  const other = await openTab(context);
  await expectOnlyB(server, other);
  await server.held[0].answer();
  await starting;
  await expectOnlyB(server, other);
  await expectOnlyB(server, old);
});

test("a write of A's answered after B signed in leaves B's lists and queue alone", async ({ context }) => {
  const server = new Server();
  await server.route(context);
  const old = await openTab(context);
  server.hold = "PUT /api/profile/favorite";
  await toggle(old, PLANE.new);
  await expect.poll(() => server.held.length).toBe(1);
  server.hold = null;
  server.session = "b"; // signed in over A's session
  const other = await openTab(context);
  await server.held[0].answer();
  await expect.poll(() => shown(other)).toEqual(["bbbbbb"]);
  await expect.poll(() => shown(old)).toEqual(["bbbbbb"]);
  expect(server.keys("a")).toEqual(["aaaaaa", "cccccc"]);
  expect(server.keys("b")).toEqual(["bbbbbb"]);
  expect(await stored(other, QUEUE_KEY)).toBeNull();
});

test("B signs in over A's session: A's unsent change is not sent as B's, but asked about", async ({ context }) => {
  const server = new Server();
  await server.route(context);
  const page = await openTab(context);
  server.down = true;
  await toggle(page, PLANE.new);
  await expect.poll(() => stored(page, QUEUE_KEY)).toContain("cccccc");
  server.down = false;
  server.session = "b";
  // The tab still thinks it is A's, and tries again.
  await page.evaluate(() => window.dispatchEvent(new Event("online")));
  await expect.poll(() => shown(page)).toEqual(["bbbbbb"]);
  await expect.poll(() => stored(page, QUEUE_KEY)).toBeNull();
  expect(await stored(page, AIRCRAFT_KEY)).not.toMatch(/aaaaaa|cccccc/);
  expect(await stored(page, LEFT_KEY)).toContain("cccccc");
  expect(await stored(page, LEFT_KEY)).not.toContain("aaaaaa");
  expect(server.keys("b")).toEqual(["bbbbbb"]);
});

test("a change made in a tab that still shows A's lists does not touch B's account", async ({ context }) => {
  const server = new Server();
  await server.route(context);
  const page = await openTab(context);
  // B signed in elsewhere; this tab, as one frozen in the background, has had no storage event.
  await page.evaluate((plane) => {
    localStorage.setItem("flighttracker:profileAccount", "tag-b");
    localStorage.setItem("flighttracker:favoriteAircraft", JSON.stringify([plane]));
  }, PLANE.b);
  server.session = "b";
  await toggle(page, PLANE.new);
  await expectOnlyB(server, page);
  expect(await everythingStored(page)).not.toContain("cccccc");
});

test("deleting the account from a tab that still shows A does not delete B's", async ({ context }) => {
  const server = new Server();
  await server.route(context);
  const page = await openTab(context);
  server.session = "b";
  expect(await page.evaluate(() => (window as any).__t.profile.deleteAccount())).toBe("changed");
  await expectOnlyB(server, page);
});

for (const unsent of [false, true]) {
  test(`signing out in a tab that still shows A does not sign B out${unsent ? ", with a change of A's unsent" : ""}`, async ({ context }) => {
    const server = new Server();
    await server.route(context);
    const page = await openTab(context);
    if (unsent) {
      server.down = true;
      await toggle(page, PLANE.new);
      await expect.poll(() => stored(page, QUEUE_KEY)).toContain("cccccc");
      server.down = false;
    }
    server.session = "b";
    expect(await signOut(page)).toBe("changed");
    expect(server.session).toBe("b");
    await expect.poll(() => shown(page)).toEqual(["bbbbbb"]);
    expect(await stored(page, AIRCRAFT_KEY)).not.toMatch(/aaaaaa|cccccc/);
    expect(server.keys("b")).toEqual(["bbbbbb"]);
    if (unsent) expect(await stored(page, LEFT_KEY)).toContain("cccccc");
    // Now that it shows B, it signs B out.
    expect(await signOut(page)).toBe("done");
    expect(server.session).toBeNull();
  });
}

test("a page of A's restored from the back/forward cache shows B's lists", async ({ context }) => {
  const server = new Server();
  await server.route(context);
  const page = await openTab(context);
  await page.evaluate((plane) => {
    localStorage.setItem("flighttracker:profileAccount", "tag-b");
    localStorage.setItem("flighttracker:favoriteAircraft", JSON.stringify([plane]));
    localStorage.setItem("flighttracker:watchedFlights", "[]");
  }, PLANE.b);
  server.session = "b";
  await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true })));
  // At once, not when the server has answered.
  expect(await shown(page)).toEqual(["bbbbbb"]);
  await expectOnlyB(server, page);
});

for (const [name, viewport] of [["1280px", { width: 1280, height: 800 }], ["390px", { width: 390, height: 844 }]] as const) {
  test(`in the app at ${name}: sign out as A, sign in as B`, async ({ page }) => {
    test.setTimeout(60_000);
    const phone = viewport.width <= 768;
    const watched = { flightNumber: "SK527", date: "2026-11-07", airport: "ARN", label: "ARN → LHR" };
    await page.setViewportSize(viewport);
    const profile = await mockSignIn(page, { aircraft: [PLANE.a, PLANE.new], watched: [watched] });
    await mockFlightApi(page);
    await page.goto("/");
    await waitForMapReady(page, 30_000);
    await page.locator(".boot-screen").waitFor({ state: "detached", timeout: 30_000 });
    const account = page.locator(phone ? ".profile-fab" : ".profile-header-button");
    const favorites = page.locator(phone ? ".favorites-panel-fab" : ".favorites-panel-toggle");
    await expect(account).toHaveAccessibleName("Account: signed in with Google");
    await account.click();
    await page.getByRole("button", { name: "Sign out" }).click();
    await expect(account).toHaveAccessibleName("Sign in");

    profile.account = "tag-b";
    profile.favorites = new Map([["aircraft|bbbbbb", { kind: "aircraft", itemKey: "bbbbbb", data: PLANE.b }]]);
    profile.watched = new Map();
    profile.signedIn = true;
    await page.reload();
    await waitForMapReady(page, 30_000);
    await page.locator(".boot-screen").waitFor({ state: "detached", timeout: 30_000 });
    await expect(account).toHaveAccessibleName("Account: signed in with Google");
    await favorites.click();
    await expect(page.getByRole("button", { name: "Remove BBB1 from favorites" })).toBeVisible();
    await expect(page.getByText(/AAA1|CCC1|SK527/)).toHaveCount(0);
    expect([...profile.favorites.keys()]).toEqual(["aircraft|bbbbbb"]);
    expect(profile.watched.size).toBe(0);
    expect(await everythingStored(page)).not.toMatch(/aaaaaa|cccccc|SK527/);
  });
}
