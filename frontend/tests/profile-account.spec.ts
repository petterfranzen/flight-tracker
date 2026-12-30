import { expect, test, type BrowserContext, type Page } from "@playwright/test";
import { mockFlightApi, waitForMapReady } from "./helpers";

// Which account the lists and the queue in this browser belong to
// (src/profile.ts), and what the page says when the profile cannot be read
// (src/ui/profileMenu.ts). One fake server answers every tab of the context.

const AIRCRAFT_KEY = "flighttracker:favoriteAircraft";
const SESSION_KEY = "flighttracker:profileSession";
const LEFT_KEY = "flighttracker:profileLeft";
const QUEUE_KEY = "flighttracker:profileQueue";
const ACCOUNT_KEY = "flighttracker:profileAccount";

const plane = (icao24: string) => ({ icao24, registration: null, callsign: null });

/** Two accounts, one session cookie (`who`), and a status to fail reads or writes with. */
class Server {
  who: string | null = "ann";
  failRead = 0;
  failWrite = 0;
  readonly lists: Record<string, string[]> = { ann: ["aaaaa1"], bob: ["bbbbb1"] };
  /** Every request but the plain read, as "METHOD path account-it-named". */
  readonly writes: string[] = [];
  reads = 0;

  async attach(context: BrowserContext): Promise<void> {
    await context.route("**/api/profile**", (route) => {
      this.reads++;
      if (this.failRead) return route.fulfill({ status: this.failRead });
      return this.who === null ? route.fulfill({ status: 401 }) : route.fulfill({ json: this.snapshot(this.who) });
    });
    await context.route("**/api/profile/**", (route) => {
      const request = route.request();
      const url = new URL(request.url());
      const named = request.headers()["x-profile-account"];
      this.writes.push(`${request.method()} ${url.pathname} ${named}`);
      if (this.failWrite) return route.fulfill({ status: this.failWrite });
      if (this.who === null) return route.fulfill({ status: 401 });
      if (named !== undefined && named !== `tag-${this.who}`) return route.fulfill({ status: 412 });
      const list = new Set(this.lists[this.who]);
      if (url.pathname.endsWith("/merge")) {
        for (const f of request.postDataJSON().favorites) list.add(f.itemKey);
      } else if (request.method() === "PUT") list.add(request.postDataJSON().itemKey);
      else list.delete(url.searchParams.get("itemKey")!);
      this.lists[this.who] = [...list];
      return route.fulfill({ json: this.snapshot(this.who) });
    });
  }

  private snapshot(who: string) {
    const favorites = this.lists[who].map((icao24) => ({ kind: "aircraft", itemKey: icao24, data: plane(icao24) }));
    return { provider: "google", account: `tag-${who}`, favorites, watched: [] };
  }
}

/** Opens (or reloads) a blank page with the modules on window.__t, as a page load does. */
async function load(page: Page): Promise<void> {
  await page.route("**/profile-test", (route) => route.fulfill({ contentType: "text/html", body: "<!doctype html><title>t</title>" }));
  await page.goto("/profile-test");
  await page.evaluate(() => localStorage.setItem("flighttracker:signInOffered", "google"));
  await page.addScriptTag({
    type: "module",
    content: `
      import * as profile from "/src/profile.ts";
      import * as favorites from "/src/favorites.ts";
      window.__t = { profile, favorites };
      profile.followOtherTabs();`,
  });
  await page.waitForFunction(() => "__t" in window);
}

/** initProfile(), and what the page then takes itself for. */
function init(page: Page): Promise<string> {
  return page.evaluate(async () => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { profile } = (window as any).__t;
    await profile.initProfile();
    return profile.isUnavailable() ? "unavailable" : profile.isSignedIn() ? "signed in" : "signed out";
  });
}

function isSignedIn(page: Page): Promise<boolean> {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return page.evaluate(() => (window as any).__t.profile.isSignedIn());
}

/** Toggles a favourite on the stored list, or on `shown` when the page still shows an older one. */
function toggle(page: Page, icao24: string, shown?: string[]): Promise<void> {
  return page.evaluate(
    ([entry, list]) => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const { favorites } = (window as any).__t;
      favorites.toggleFavoriteAircraft(list ?? favorites.loadFavoriteAircraft(), entry);
    },
    [plane(icao24), shown?.map(plane) ?? null] as const,
  );
}

function stored(page: Page, key: string): Promise<unknown> {
  return page.evaluate((k) => localStorage.getItem(k), key);
}

async function favourites(page: Page): Promise<string[]> {
  return (JSON.parse(((await stored(page, AIRCRAFT_KEY)) as string) ?? "[]") as { icao24: string }[]).map((a) => a.icao24);
}

/** Ann has signed in here before; her next page load cannot read the profile, and she adds a favourite. */
async function unreadLoad(page: Page, server: Server, status: number): Promise<void> {
  await server.attach(page.context());
  await load(page);
  expect(await init(page)).toBe("signed in");
  server.writes.length = 0;

  server.failRead = status;
  await load(page);
  expect(await init(page)).toBe("unavailable");
  await toggle(page, "aaaaa2");
  expect(await favourites(page)).toEqual(["aaaaa1", "aaaaa2"]);
  expect(await stored(page, QUEUE_KEY)).toContain("aaaaa2");
  expect(server.writes).toEqual([]); // nothing is sent before it is known to whom
  server.failRead = 0;
}

for (const status of [429, 503]) {
  test(`profile read ${status} on load, then the same person: the change made meanwhile is sent`, async ({ page }) => {
    const server = new Server();
    await unreadLoad(page, server, status);

    await load(page);
    expect(await init(page)).toBe("signed in");
    await expect.poll(() => server.lists.ann).toEqual(["aaaaa1", "aaaaa2"]);
    await expect.poll(() => stored(page, QUEUE_KEY)).toBeNull();
    expect(await favourites(page)).toEqual(["aaaaa1", "aaaaa2"]);
    expect(server.writes).toEqual(["PUT /api/profile/favorite tag-ann"]);
  });

  test(`profile read ${status} on load, then another person: nothing of the first one's goes along`, async ({ page }) => {
    const server = new Server();
    await unreadLoad(page, server, status);

    server.who = "bob";
    await load(page);
    expect(await init(page)).toBe("signed in");
    expect(await stored(page, QUEUE_KEY)).toBeNull();
    // Set aside: Bob is asked, and it is not among his.
    expect(await stored(page, LEFT_KEY)).toContain("aaaaa2");
    expect(await stored(page, LEFT_KEY)).not.toContain("aaaaa1");
    expect(await favourites(page)).toEqual(["bbbbb1"]);
    // Bob's own change is sent, and is the only one.
    await toggle(page, "bbbbb2");
    await expect.poll(() => server.lists.bob).toEqual(["bbbbb1", "bbbbb2"]);
    expect(server.writes).toEqual(["PUT /api/profile/favorite tag-bob"]);
    expect(server.lists.ann).toEqual(["aaaaa1"]);
  });

  test(`profile read ${status} on load, then signed out: the unsent change is set aside, for no account`, async ({ page }) => {
    const server = new Server();
    await unreadLoad(page, server, status);

    server.who = null;
    await load(page);
    expect(await init(page)).toBe("signed out");
    expect(await stored(page, QUEUE_KEY)).toBeNull();
    expect(await stored(page, ACCOUNT_KEY)).toBeNull();
    expect(await stored(page, LEFT_KEY)).toContain("aaaaa2");
    expect(await favourites(page)).toEqual([]);
    await toggle(page, "ccccc1");
    expect(await stored(page, QUEUE_KEY)).toBeNull();
    expect(server.writes).toEqual([]);
  });

  test(`profile read ${status} on load is tried again a minute later`, async ({ page }) => {
    await page.clock.install();
    const server = new Server();
    await unreadLoad(page, server, status);
    await page.clock.fastForward(61_000);
    await expect.poll(() => isSignedIn(page)).toBe(true);
    await expect.poll(() => server.lists.ann).toEqual(["aaaaa1", "aaaaa2"]);
  });
}

test("a queued write that names no account is dropped, not sent", async ({ page }) => {
  const server = new Server();
  await server.attach(page.context());
  await load(page);
  await page.evaluate(
    ([session, queue]) => {
      localStorage.setItem(session, "google");
      localStorage.setItem(queue, JSON.stringify([{ item: "x", method: "DELETE", url: "/api/profile/favorite?kind=aircraft&itemKey=aaaaa1", id: "a" }]));
    },
    [SESSION_KEY, QUEUE_KEY],
  );
  expect(await init(page)).toBe("signed in");
  expect(await stored(page, QUEUE_KEY)).toBeNull();
  expect(server.writes).toEqual([]);
});

test("a write that arrives in another account's session is refused, and the page follows", async ({ page }) => {
  const server = new Server();
  await server.attach(page.context());
  await load(page);
  expect(await init(page)).toBe("signed in");
  server.writes.length = 0;

  server.who = "bob"; // signed in where this browser's storage does not show it yet
  await toggle(page, "aaaaa2");
  await expect.poll(() => favourites(page)).toEqual(["bbbbb1"]);
  await expect.poll(() => stored(page, QUEUE_KEY)).toBeNull();
  expect(server.writes).toEqual(["PUT /api/profile/favorite tag-ann"]);
  expect(server.lists).toEqual({ ann: ["aaaaa1"], bob: ["bbbbb1"] });
});

test("two tabs: when another person signs in in one, the other drops the queue and follows", async ({ page, context }) => {
  const server = new Server();
  await server.attach(context);
  await load(page);
  expect(await init(page)).toBe("signed in");
  server.writes.length = 0;
  server.failWrite = 503;
  await toggle(page, "aaaaa2"); // waits in the queue
  await expect.poll(() => server.writes.length).toBe(1);

  server.who = "bob";
  server.failWrite = 0;
  const reads = server.reads;
  const other = await context.newPage();
  await load(other);
  expect(await init(other)).toBe("signed in");

  // The first tab hears of it and reads the profile again: one read by each tab.
  await expect.poll(async () => server.reads >= reads + 2 && (await isSignedIn(page))).toBe(true);
  await toggle(page, "bbbbb2");
  await expect.poll(() => server.lists.bob).toEqual(["bbbbb1", "bbbbb2"]);
  expect(server.lists.ann).toEqual(["aaaaa1"]);
  expect(await favourites(page)).toEqual(["bbbbb1", "bbbbb2"]);
});

test("two tabs: a change built on the previous account's list does not reach the new one", async ({ page }) => {
  const server = new Server();
  await server.attach(page.context());
  await load(page);
  expect(await init(page)).toBe("signed in");
  server.writes.length = 0;

  // Another tab has just stored Bob's account and lists; its storage event has
  // not come (a write in this tab fires none here).
  server.who = "bob";
  await page.evaluate(
    ([account, aircraft, lists]) => {
      localStorage.setItem(aircraft, lists);
      localStorage.setItem(account, "tag-bob");
    },
    [ACCOUNT_KEY, AIRCRAFT_KEY, JSON.stringify([plane("bbbbb1")])],
  );
  const reads = server.reads;
  await toggle(page, "aaaaa2", ["aaaaa1"]);
  await expect.poll(() => server.reads).toBe(reads + 1);
  await expect.poll(() => isSignedIn(page)).toBe(true);
  expect(await favourites(page)).toEqual(["bbbbb1"]);
  expect(await stored(page, QUEUE_KEY)).toBeNull();
  expect(server.writes).toEqual([]);
});

test("two tabs: signing out in one signs the other out", async ({ page, context }) => {
  const server = new Server();
  await server.attach(context);
  await load(page);
  expect(await init(page)).toBe("signed in");
  const other = await context.newPage();
  await load(other);
  server.who = null;
  expect(await init(other)).toBe("signed out");
  await expect.poll(() => isSignedIn(page)).toBe(false);
  server.writes.length = 0;
  await toggle(page, "ccccc1");
  expect(await stored(page, QUEUE_KEY)).toBeNull();
  expect(server.writes).toEqual([]);
});

test("two tabs: one that hears of a sign-out half way does not take the session up again", async ({ page, context }) => {
  const server = new Server();
  await server.attach(context);
  await load(page);
  expect(await init(page)).toBe("signed in");
  const other = await context.newPage();
  await load(other);
  // What the first tab stores about the session from here on.
  await page.evaluate((keys) => {
    const set = Storage.prototype.setItem;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const stored: string[] = ((window as any).__stored = []);
    Storage.prototype.setItem = function (key, value) {
      if (keys.includes(key)) stored.push(key);
      set.call(this, key, value);
    };
  }, [SESSION_KEY, ACCOUNT_KEY]);
  // The other tab stops after each key it removes, long enough for the first one to act on it.
  await other.evaluate((keys) => {
    const remove = Storage.prototype.removeItem;
    Storage.prototype.removeItem = function (key) {
      const had = this.getItem(key) !== null;
      remove.call(this, key);
      if (!had || !keys.includes(key)) return;
      const until = performance.now() + 300;
      while (performance.now() < until);
    };
  }, [SESSION_KEY, ACCOUNT_KEY]);
  server.who = null;
  expect(await init(other)).toBe("signed out");
  await expect.poll(() => isSignedIn(page)).toBe(false);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  expect(await page.evaluate(() => (window as any).__stored)).toEqual([]);
  expect(await stored(other, SESSION_KEY)).toBeNull();
});

for (const [name, viewport] of [
  ["1280px", { width: 1280, height: 800 }],
  ["390px", { width: 390, height: 844 }],
] as const) {
  for (const status of [429, 503]) {
    test(`profile read ${status} at ${name}: the menu says it could not load, and tries again`, async ({ page }) => {
      await page.setViewportSize(viewport);
      const server = new Server();
      server.failRead = status;
      await mockFlightApi(page);
      await page.route("**/api/auth/providers", (route) => route.fulfill({ json: { enabled: true, providers: ["google"] } }));
      await server.attach(page.context());
      await page.goto("/");
      await waitForMapReady(page);

      const button = page.getByRole("button", { name: "Account: could not be loaded" });
      await expect(button).toBeVisible();
      await expect(page.getByRole("button", { name: "Sign in", exact: true })).toHaveCount(0);
      await button.click();
      const menu = page.getByRole("dialog", { name: "Account not loaded" });
      await expect(menu).toContainText("Your account could not be loaded.");
      await expect(menu.getByRole("link", { name: "Continue with Google" })).toHaveCount(0);

      await menu.getByRole("button", { name: "Try again" }).click();
      await expect(menu).toContainText("Still could not load your account.");

      server.failRead = 0;
      await menu.getByRole("button", { name: "Try again" }).click();
      await expect(page.getByRole("button", { name: "Account: signed in with Google" })).toBeVisible();
      await expect(page.getByRole("dialog", { name: "Signed in with Google" })).toBeVisible();
    });
  }
}
