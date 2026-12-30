import { test, expect, type Page } from "@playwright/test";
import { copyFileSync, cpSync, appendFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { writeShell } from "../scripts/offlineShell";
import { stubBasemapTiles, waitForMapReady } from "./helpers";
import { buildRelease, entryScript, patchedWorker, ReleaseServer } from "./offlineShellServer";

/**
 * The service worker of the real build (public/sw.js, scripts/offlineShell.ts):
 * the app opens without its server, and a deploy always replaces what was kept.
 * Two releases of the app are built and served by a server the test can deploy
 * to, break and take down.
 */

let root: string;
let releaseA: string;
let releaseB: string;
let server: ReleaseServer;
let url: string;

test.beforeAll(() => {
  test.setTimeout(120_000);
  root = mkdtempSync(join(tmpdir(), "offline-shell-"));
  releaseA = buildRelease(join(root, "a"));
  releaseB = buildRelease(join(root, "b"), { VITE_NOTIFY: "true" });
  expect(entryScript(releaseA)).not.toBe(entryScript(releaseB));
});

test.afterAll(() => rmSync(root, { recursive: true, force: true }));

test.beforeEach(async ({ page }) => {
  server = new ReleaseServer(releaseA);
  url = await server.start();
  await stubBasemapTiles(page);
  await page.routeWebSocket("**/ws/live", () => {});
});

test.afterEach(() => server.stop());

/** Every shell kept in the browser, by name, with the paths in it. */
function keptShells(page: Page): Promise<Record<string, string[]>> {
  return page.evaluate(async () => {
    const shells: Record<string, string[]> = {};
    for (const name of await caches.keys()) {
      shells[name] = (await (await caches.open(name)).keys()).map((request) => new URL(request.url).pathname);
    }
    return shells;
  });
}

/** Waits until the complete shell of `dir` is kept and its worker is in charge. */
async function waitForShell(page: Page, dir: string): Promise<void> {
  await expect
    .poll(async () => Object.values(await keptShells(page)).some((files) => files.includes(entryScript(dir))), { timeout: 15_000 })
    .toBe(true);
  await page.waitForFunction(() => navigator.serviceWorker.controller?.state === "activated");
}

/** Asks the browser to look for a new worker and waits for the outcome of its install. */
function updateWorker(page: Page): Promise<string> {
  return page.evaluate(async () => {
    const registration = await navigator.serviceWorker.ready;
    await registration.update();
    const worker = registration.installing ?? registration.waiting;
    if (!worker) return "no new worker";
    return new Promise<string>((resolve) => {
      const settle = (): void => {
        if (worker.state === "activated" || worker.state === "redundant") resolve(worker.state);
      };
      worker.addEventListener("statechange", settle);
      settle();
    });
  });
}

function runningScript(page: Page): Promise<string> {
  return page.evaluate(() => new URL(document.querySelector<HTMLScriptElement>('script[src^="/assets/"]')!.src).pathname);
}

async function expectAppOpen(page: Page, dir: string): Promise<void> {
  await expect(page.locator(".map-container canvas").first()).toBeAttached();
  expect(await runningScript(page)).toBe(entryScript(dir));
}

test("the app opens without its server, says so, and keeps no answer of the API", async ({ page }) => {
  await page.goto(url);
  await waitForMapReady(page);
  await waitForShell(page, releaseA);
  const files = Object.values(await keptShells(page)).flat();
  expect(files).toContain("/");
  expect(files).toContain("/privacy");
  expect(files.filter((path) => path.startsWith("/api") || path.startsWith("/sign-in") || path === "/sw.js")).toEqual([]);

  server.down = true;
  await page.reload();
  await expectAppOpen(page, releaseA);
  await expect(page.locator(".boot-credit")).toHaveText("Aircraft positions: The OpenSky Network"); // named offline too
  await expect(page.locator(".tracked-chip-credit")).toHaveText("Data: OpenSky");
  await expect(page.locator(".offline-banner")).toContainText("Can't reach the flight server", { timeout: 15_000 });

  await page.goto(`${url}/privacy`);
  await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
});

test("an app opened without its server loads by itself once the server is back", async ({ page }) => {
  await page.goto(url);
  await waitForShell(page, releaseA);
  server.down = true;
  await page.reload();
  await expect(page.locator(".offline-banner")).toContainText("Can't reach", { timeout: 15_000 });

  const loaded = page.waitForResponse((r) => r.url().includes("/api/flights/live") && r.ok(), { timeout: 25_000 });
  server.down = false;
  await loaded;
  await expect(page.locator(".offline-banner")).toBeHidden({ timeout: 15_000 });
});

test("the kept page also stands in for a gateway error", async ({ page }) => {
  await page.goto(url);
  await waitForShell(page, releaseA);
  server.gatewayStatus = 502;
  await page.reload();
  await expectAppOpen(page, releaseA);
});

test("a deploy is on screen at the very next load, and is what opens offline after it", async ({ page }) => {
  await page.goto(url);
  await waitForShell(page, releaseA);

  server.serve(releaseB);
  await page.reload();
  await expectAppOpen(page, releaseB);
  await waitForShell(page, releaseB);

  server.down = true;
  const missing: string[] = [];
  page.on("requestfailed", (request) => {
    if (request.url().includes("/assets/")) missing.push(request.url());
  });
  await page.reload();
  await expectAppOpen(page, releaseB);
  expect(missing).toEqual([]);
});

test("only the newest shell and the one before it are kept", async ({ page }) => {
  await page.goto(url);
  await waitForShell(page, releaseA);
  await page.evaluate(() => caches.open("skygrid-shell-0ld"));
  server.serve(releaseB);
  await page.reload();
  await waitForShell(page, releaseB);
  await expect.poll(async () => Object.keys(await keptShells(page)).length).toBe(2);
});

test("a deploy that is only half there leaves the previous shell whole", async ({ page }) => {
  await page.goto(url);
  await waitForShell(page, releaseA);
  const before = await keptShells(page);

  server.serve(releaseB);
  server.missing.add(entryScript(releaseB));
  expect(await updateWorker(page)).toBe("redundant");
  expect(await keptShells(page)).toEqual(before);

  server.down = true;
  await page.reload();
  await expectAppOpen(page, releaseA);
});

test("a deploy that changes only the worker, cut short, leaves the shell in use whole", async ({ page }) => {
  const workerOnly = join(root, "worker-only");
  cpSync(releaseA, workerOnly, { recursive: true });
  copyFileSync(new URL("../public/sw.js", import.meta.url), join(workerOnly, "sw.js"));
  appendFileSync(join(workerOnly, "sw.js"), "\n// changed\n");
  writeShell(workerOnly);

  await page.goto(url);
  await waitForShell(page, releaseA);
  const before = await keptShells(page);

  server.serve(workerOnly);
  server.missing.add("/manifest.json");
  expect(await updateWorker(page)).toBe("redundant");
  expect(await keptShells(page)).toEqual(before);

  server.down = true;
  await page.reload();
  await expectAppOpen(page, releaseA);
});

test("a new worker never keeps the previous build's page", async ({ page }) => {
  await page.goto(url);
  await waitForShell(page, releaseA);
  const before = await keptShells(page);

  server.replaced.set("/sw.js", patchedWorker(releaseB, "", ""));
  expect(await updateWorker(page)).toBe("redundant");
  expect(await keptShells(page)).toEqual(before);
});

test("switched off, the worker deletes what it kept and stays out of the way", async ({ page }) => {
  await page.goto(url);
  await waitForShell(page, releaseA);

  server.replaced.set("/sw.js", patchedWorker(releaseA, "const OFFLINE_SHELL = true;", "const OFFLINE_SHELL = false;"));
  expect(await updateWorker(page)).toBe("activated");
  expect(await keptShells(page)).toEqual({});

  server.down = true;
  await expect(page.reload()).rejects.toThrow(/ERR_/);
});
