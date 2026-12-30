import { expect, test } from "@playwright/test";
import { flightStatusOf, LIVE_FIXTURE, mockFlightApi, mockSignIn, renderedPlanes, seedWatched, waitForMapReady } from "./helpers";

// The app boots MapLibre under software WebGL: a couple of map views and a
// background poll per test need more than the default test budget on a busy box.
test.setTimeout(60_000);

// Signed in: search a flight before it flies -> Watch -> "not airborne yet" (saved
// to the profile) -> the background poll matches it to a live aircraft -> the
// watch list offers Go to -> it is selected on the map.

const plane = LIVE_FIXTURE.find((p) => p.callsign === "SAS2112")!; // airborne in the fixture
const row = (airborne: boolean) => ({
  flightNumber: "SK2112",
  callsign: "SAS2112",
  direction: "arrivals",
  airport: "ARN",
  departureIata: "LHR",
  arrivalIata: "ARN",
  scheduled: "2026-11-02T10:05:00Z",
  estimated: "2026-11-02T10:20:00Z",
  actual: null,
  gate: "F12",
  terminal: "5",
  statusCode: "SCH",
  status: "Scheduled",
  icao24: airborne ? plane.icao24 : null,
  airborne,
  flightStatus: airborne ? flightStatusOf("LIVE", plane.observedAt) : { state: "NOT_LEFT", airport: null, lastHeardAt: null },
});
const WATCHED = [{ flightNumber: "SK2112", date: "2026-11-02", airport: "ARN", label: "LHR → ARN" }];

test("search, watch, not airborne, saved to the profile", async ({ page }) => {
  await mockFlightApi(page);
  const profile = await mockSignIn(page);
  const queries: string[] = [];
  await page.route("**/api/schedule/search*", (route) => {
    queries.push(new URL(route.request().url()).search);
    return route.fulfill({ json: [row(false)] });
  });
  await page.goto("/");
  await waitForMapReady(page);

  // Desktop: the search panel is always shown.
  await page.getByRole("textbox", { name: "Flight number" }).fill("sk2112");
  await page.locator(".flight-search-date").fill("2026-11-02");
  await page.locator(".flight-search-submit").click();

  const result = page.locator(".flight-search-hit");
  await expect(result).toContainText("SK2112 LHR → ARN");
  await expect(result).toContainText("gate F12");
  await expect(result).toContainText("Scheduled");
  expect(queries[0]).toContain("flight=sk2112");
  await result.getByRole("button", { name: "Watch", exact: true }).click();

  const item = page.locator(".flight-search-item");
  await expect(item).toContainText("SK2112");
  await expect(item.locator(".flight-search-ground")).toHaveText("not airborne yet");
  await expect(item.locator(".flight-search-goto")).toHaveCount(0);

  // Saved to the profile, and cached in the browser.
  await expect.poll(() => [...profile.watched.keys()]).toEqual(["SK2112|2026-11-02|ARN"]);
  const stored = await page.evaluate(() => localStorage.getItem("flighttracker:watchedFlights"));
  expect(stored).toContain("SK2112");
});

test("the panel offers Go to once the background poll finds it airborne", async ({ page }) => {
  await page.clock.install();
  await mockFlightApi(page);
  let airborne = false;
  await page.route("**/api/schedule/search*", (route) => route.fulfill({ json: [row(airborne)] }));
  await seedWatched(page, WATCHED);
  await page.goto("/");
  await waitForMapReady(page);

  // The aircraft appears in live state; the next background poll learns it.
  airborne = true;
  await page.clock.runFor(61_000);
  const go = page.locator(".flight-search-item .flight-search-goto");
  await expect(go).toBeVisible();
  await go.click();
  await page.clock.runFor(2_000);

  await expect
    .poll(async () => (await renderedPlanes(page)).some((p) => p.icao24 === plane.icao24 && p.selected), { timeout: 10_000 })
    .toBe(true);
});

test("on a phone the new watch entry is visible without scrolling the panel, and its stop-watching button clears the tap-target minimum", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await mockFlightApi(page);
  await mockSignIn(page);
  await page.route("**/api/schedule/search*", (route) => route.fulfill({ json: [row(false)] }));
  await page.goto("/");
  await waitForMapReady(page);

  await page.locator(".flight-search-fab").click();
  await page.getByRole("textbox", { name: "Flight number" }).fill("sk2112");
  await page.locator(".flight-search-date").fill("2026-11-02");
  await page.locator(".flight-search-submit").click();

  const result = page.locator(".flight-search-hit");
  await expect(result).toContainText("SK2112 LHR → ARN");
  // #552: a hit is one row, text left and Watch right, not three stacked rows.
  const hit = await result.evaluate((el) => {
    const r = el.getBoundingClientRect();
    const panel = el.closest(".flight-search-panel")!.getBoundingClientRect();
    const watch = el.querySelector(".flight-search-watch")!.getBoundingClientRect();
    const name = el.querySelector(".flight-search-name")!.getBoundingClientRect();
    return { height: r.height, right: r.right, panelRight: panel.right, watch: { w: watch.width, h: watch.height, left: watch.left }, nameRight: name.right };
  });
  expect(hit.height).toBeLessThanOrEqual(64);
  expect(hit.right).toBeLessThanOrEqual(hit.panelRight);
  expect(hit.watch.w).toBeGreaterThanOrEqual(44);
  expect(hit.watch.h).toBeGreaterThanOrEqual(44);
  expect(hit.watch.left).toBeGreaterThanOrEqual(hit.nameRight); // beside the text, not under it
  await result.getByRole("button", { name: "Watch", exact: true }).click();

  const content = page.locator(".flight-search-panel");
  const item = page.locator(".flight-search-item").last();
  await expect(item).toContainText("SK2112");

  // The panel keeps its own viewport-tied scroll box: short content grows it
  // (no fixed 320 px card cap any more, section9-hq#264) but it can never be
  // taller than the screen and scrolls itself when it is.
  const box = await content.evaluate((el) => {
    const r = el.getBoundingClientRect();
    return {
      clientHeight: el.clientHeight,
      scrollHeight: el.scrollHeight,
      overflowY: getComputedStyle(el).overflowY,
      top: r.top,
      bottom: r.bottom,
    };
  });
  expect(box.overflowY).toBe("auto");
  expect(box.clientHeight).toBeLessThanOrEqual(844 - 32);
  expect(box.top).toBeGreaterThanOrEqual(15);
  expect(box.bottom).toBeLessThanOrEqual(844 - 15);

  // ... and the new entry is inside that box without the user scrolling it.
  await expect
    .poll(
      async () => {
        const c = await content.boundingBox();
        const i = await item.boundingBox();
        if (!c || !i) return "no box";
        if (i.y < c.y - 1) return `above the box (item ${i.y} < ${c.y})`;
        if (i.y + i.height > c.y + c.height + 1) return `below the box (${i.y + i.height} > ${c.y + c.height})`;
        return "visible";
      },
      { timeout: 5_000 },
    )
    .toBe("visible");

  // The one control that removes a watch clears 44x44 on a phone.
  const remove = await page.locator(".flight-search-remove").boundingBox();
  expect(remove).not.toBeNull();
  expect(remove!.width).toBeGreaterThanOrEqual(44);
  expect(remove!.height).toBeGreaterThanOrEqual(44);
});

test("on a short desktop window the flight number field stays on screen with many watched flights, and the route hints fit", async ({ page }) => {
  await page.setViewportSize({ width: 1024, height: 700 });
  await mockFlightApi(page);
  await page.route("**/api/schedule/search*", (route) => route.fulfill({ json: [] }));
  await seedWatched(page, [
    { flightNumber: "SK145", date: "2026-12-08", airport: "ARN", label: "ARN → GOT" },
    { flightNumber: "SK2112", date: "2026-11-02", airport: "ARN", label: "LHR → ARN" },
    { flightNumber: "BA776", date: "2026-11-03", airport: "ARN", label: "LHR → ARN" },
    { flightNumber: "DY4321", date: "2026-11-04", airport: "ARN", label: "ARN → OSL" },
  ]);
  await page.goto("/");
  await waitForMapReady(page);
  await expect(page.locator(".flight-search-item")).toHaveCount(4);

  const g = await page.locator(".flight-search-panel").evaluate((el) => {
    const box = el.getBoundingClientRect();
    const input = el.querySelector(".flight-search-form .flight-search-input")!.getBoundingClientRect();
    const watched = el.querySelector(".flight-search-watchlist") as HTMLElement;
    const fits = [".flight-search-from", ".flight-search-to"].map((q) => {
      const f = el.querySelector(q) as HTMLInputElement;
      const cs = getComputedStyle(f);
      const probe = document.createElement("span");
      probe.style.cssText = `position:absolute;visibility:hidden;white-space:pre;font:${cs.font};letter-spacing:${cs.letterSpacing}`;
      probe.textContent = f.placeholder;
      document.body.appendChild(probe);
      const w = probe.getBoundingClientRect().width;
      probe.remove();
      return f.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight) - w;
    });
    return {
      top: box.top, bottom: box.bottom, scrollTop: el.scrollTop,
      inputTop: input.top, inputBottom: input.bottom,
      watchedScrolls: watched.scrollHeight > watched.clientHeight, fits,
    };
  });
  expect(g.scrollTop).toBe(0);
  expect(g.inputTop).toBeGreaterThanOrEqual(g.top);
  expect(g.inputBottom).toBeLessThanOrEqual(g.bottom); // the field is visible without scrolling the card
  expect(g.watchedScrolls).toBe(true); // the list scrolls on its own instead
  for (const room of g.fits) expect(room).toBeGreaterThanOrEqual(0); // "From: LHR" / "To: ARN" are not clipped
  await expect(page.locator(".flight-search-heading")).toHaveText("Watched flights (4)");
});

test("on a short desktop window one watched flight is never clipped, wrapped title included", async ({ page }) => {
  await page.setViewportSize({ width: 1024, height: 700 });
  await mockFlightApi(page);
  await page.route("**/api/schedule/search*", (route) => route.fulfill({ json: [] }));
  await seedWatched(page, [{ flightNumber: "SK145", date: "2026-12-08", airport: "ARN", label: "ARN → GOT" }]);
  await page.goto("/");
  await waitForMapReady(page);
  await expect(page.locator(".flight-search-item")).toHaveCount(1);
  const g = await page.locator(".flight-search-watchlist").evaluate((el) => {
    const box = el.getBoundingClientRect();
    const buttons = [...el.querySelectorAll(".flight-search-bell, .flight-search-remove")].map((b) => b.getBoundingClientRect());
    return { scrolls: el.scrollHeight > el.clientHeight, bottom: box.bottom, buttons: buttons.map((b) => b.bottom) };
  });
  expect(g.scrolls).toBe(false);
  for (const bottom of g.buttons) expect(bottom).toBeLessThanOrEqual(g.bottom);
});

test("on desktop the search card is compact: two watched flights fit, and fields, Search and remove share sane sizes (#551, #553)", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await mockFlightApi(page);
  await page.route("**/api/schedule/search*", (route) => route.fulfill({ json: [] }));
  await seedWatched(page, [
    { flightNumber: "SK145", date: "2026-12-08", airport: "ARN", label: "ARN → GOT" },
    { flightNumber: "SK2112", date: "2026-11-02", airport: "ARN", label: "LHR → ARN" },
  ]);
  await page.goto("/");
  await waitForMapReady(page);

  const panel = page.locator(".flight-search-panel");
  await expect(page.locator(".flight-search-item")).toHaveCount(2);
  const g = await panel.evaluate((el) => {
    const box = el.getBoundingClientRect();
    const rect = (q: string) => [...el.querySelectorAll(q)].map((n) => n.getBoundingClientRect());
    const input = el.querySelector(".flight-search-form .flight-search-input") as HTMLInputElement;
    // The placeholder's own width against the field's text box.
    const probe = document.createElement("span");
    const cs = getComputedStyle(input);
    probe.style.cssText = `position:absolute;visibility:hidden;white-space:pre;font:${cs.font};letter-spacing:${cs.letterSpacing}`;
    probe.textContent = input.placeholder;
    document.body.appendChild(probe);
    const placeholderWidth = probe.getBoundingClientRect().width;
    probe.remove();
    const textBox = input.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight);
    return {
      top: box.top, bottom: box.bottom, scrollTop: el.scrollTop,
      items: rect(".flight-search-item"),
      fields: rect(".flight-search-form input, .flight-search-submit").map((r) => r.height),
      submit: rect(".flight-search-submit")[0],
      removes: rect(".flight-search-remove"),
      names: [...el.querySelectorAll(".flight-search-item .flight-search-name")].map((n) => {
        const r = n.getBoundingClientRect();
        return el.getBoundingClientRect().right - r.right;
      }),
      placeholderWidth, textBox,
    };
  });
  expect(g.scrollTop).toBe(0);
  for (const item of g.items) {
    expect(item.top).toBeGreaterThanOrEqual(g.top);
    expect(item.bottom).toBeLessThanOrEqual(g.bottom); // both watched rows visible without scrolling
  }
  const first = g.fields[0];
  expect(first).toBeGreaterThanOrEqual(32);
  for (const height of g.fields) expect(Math.abs(height - first)).toBeLessThanOrEqual(1);
  expect(g.submit.width).toBeGreaterThanOrEqual(32);
  expect(g.submit.height).toBeGreaterThanOrEqual(32);
  for (const r of g.removes) {
    expect(r.width).toBeGreaterThanOrEqual(32);
    expect(r.height).toBeGreaterThanOrEqual(32);
  }
  for (const gap of g.names) expect(gap).toBeGreaterThanOrEqual(4);
  expect(g.placeholderWidth).toBeLessThanOrEqual(g.textBox);

  // Favourites and the legend are still on screen below the card.
  for (const q of [".favorites-panel-toggle", ".map-legend-toggle"]) {
    const b = await page.locator(q).first().boundingBox();
    expect(b, q).not.toBeNull();
    expect(b!.y + b!.height).toBeLessThanOrEqual(800);
  }
});

// --- section9-hq#535: what a not-airborne watch says, and when an old one leaves ---

/** A Swedavia schedule row as the poll resolves it, with just the fields these tests drive. */
const statusRow = (flightNumber: string, status: string, over: Record<string, unknown> = {}) => ({
  flightNumber,
  callsign: null,
  direction: "departures",
  airport: "ARN",
  departureIata: "ARN",
  arrivalIata: "LHR",
  scheduled: "2026-11-03T09:00:00Z",
  estimated: null,
  actual: null,
  gate: "F58",
  terminal: "5",
  statusCode: "SCH",
  status,
  icao24: null,
  airborne: false,
  ...over,
});

test("the line under a not-airborne watch follows the status (#535 rule 1)", async ({ page }) => {
  // Freeze at the fixtures' own day: an unfrozen clock would (rightly) drop
  // some of these as old before the assertions run.
  await page.clock.install({ time: new Date("2026-11-03T12:00:00Z") });
  await mockFlightApi(page);
  await page.route("**/api/schedule/search*", (route) => {
    const flight = (new URL(route.request().url()).searchParams.get("flight") ?? "").toUpperCase();
    const rows = flight === "SK527" ? [statusRow("SK527", "Departed")]
      : flight === "SK2112" ? [statusRow("SK2112", "Flight plan filed")]
      : flight === "BA778" ? [statusRow("BA778", "Landed", { actual: "2026-11-03T08:30:00Z" })]
      : [statusRow("SK401", "Cancelled")];
    return route.fulfill({ json: rows });
  });
  await seedWatched(page, [
    { flightNumber: "SK527", date: "2026-11-03", airport: "ARN", label: "ARN → LHR" },
    { flightNumber: "SK2112", date: "2026-11-03", airport: "ARN", label: "ARN → LHR" },
    { flightNumber: "BA778", date: "2026-11-03", airport: "ARN", label: "ARN → LHR" },
    { flightNumber: "SK401", date: "2026-11-03", airport: "ARN", label: "ARN → LHR" },
  ]);
  await page.goto("/");
  await waitForMapReady(page);

  const items = page.locator(".flight-search-item");
  const ground = (num: string) => items.filter({ hasText: num }).locator(".flight-search-ground");

  // A departed row with no live aircraft says so, and offers no Go to.
  await expect(ground("SK527")).toHaveText("no live position");
  await expect(items.filter({ hasText: "SK527" }).locator(".flight-search-goto")).toHaveCount(0);
  // Still before departure: "not airborne yet".
  await expect(ground("SK2112")).toHaveText("not airborne yet");
  // Landed, with a time known: "landed HH:MM".
  await expect(ground("BA778")).toHaveText("landed 09:30");
  // Cancelled: the status alone.
  await expect(ground("SK401")).toHaveText("Cancelled");
});

test("a past-day finished watch is dimmed, then dropped 24 h after its time and the FAB badge falls (#535 rule 2)", async ({ page }) => {
  // A fixed instant so "today" and the 24 h boundary are deterministic: Stockholm
  // local 2026-11-03 13:00. The watched flight is yesterday's, landed at
  // 12:00:30Z — 23 h 59 m 30 s before the boot poll, so it survives it and reads
  // "finished", then one poll tick later it is over 24 h old and leaves.
  const base = new Date("2026-11-03T12:00:00Z");
  await page.clock.install({ time: base });
  await mockFlightApi(page);
  await page.route("**/api/schedule/search*", (route) => {
    const flight = (new URL(route.request().url()).searchParams.get("flight") ?? "").toUpperCase();
    const rows = flight === "SK527"
      ? [statusRow("SK527", "Landed", { scheduled: "2026-11-02T09:00:00Z", actual: "2026-11-02T12:00:30Z" })]
      : [statusRow("SK2112", "Scheduled", { scheduled: "2026-11-03T15:00:00Z" })];
    return route.fulfill({ json: rows });
  });
  await seedWatched(page, [
    { flightNumber: "SK527", date: "2026-11-02", airport: "ARN", label: "ARN → LHR" },
    { flightNumber: "SK2112", date: "2026-11-03", airport: "ARN", label: "ARN → LHR" },
  ]);
  await page.goto("/");
  await waitForMapReady(page);

  const fab = page.locator(".flight-search-fab");
  await expect(fab.locator(".flight-search-count")).toHaveText("2");

  // Still inside the 24 h window: kept, marked finished, and dimmed.
  const old = page.locator(".flight-search-item--finished");
  await expect(old).toHaveCount(1);
  await expect(old).toContainText("SK527");
  await expect(old.locator(".flight-search-ground")).toHaveText("finished");

  // One poll tick later it is over 24 h old: gone, and the badge drops by one.
  await page.clock.runFor(61_000);
  await expect(page.locator(".flight-search-item")).toHaveCount(1);
  await expect(page.locator(".flight-search-item")).toContainText("SK2112");
  await expect(old).toHaveCount(0);
  await expect(fab.locator(".flight-search-count")).toHaveText("1");
});


test("a watch with no status more than two days past leaves the list on its own (#535 rule 3)", async ({ page }) => {
  await page.clock.install({ time: new Date("2026-11-03T12:00:00Z") });
  await mockFlightApi(page);
  await page.route("**/api/schedule/search*", (route) => {
    const flight = (new URL(route.request().url()).searchParams.get("flight") ?? "").toUpperCase();
    const rows = flight === "SK527"
      ? [{ ...statusRow("SK527", "Scheduled"), status: null }]
      : [statusRow("SK2112", "Scheduled", { scheduled: "2026-11-03T15:00:00Z" })];
    return route.fulfill({ json: rows });
  });
  // SK527 is a resolved row with no status, three days past; SK2112 is today's.
  await seedWatched(page, [
    { flightNumber: "SK527", date: "2026-10-31", airport: "ARN", label: "ARN → LHR" },
    { flightNumber: "SK2112", date: "2026-11-03", airport: "ARN", label: "ARN → LHR" },
  ]);
  await page.goto("/");
  await waitForMapReady(page);

  await expect(page.locator(".flight-search-count")).toHaveText("1");
  const items = page.locator(".flight-search-item");
  await expect(items).toHaveCount(1);
  await expect(items).toContainText("SK2112");
});

// --- section9-hq#560: watched-flight details (both ends, aircraft) ---

/** AeroDataBox details as /api/schedule/details returns them. */
const detailsFixture = (over: Record<string, unknown> = {}) => ({
  departure: {
    iata: "STN",
    airportName: "London Stansted",
    terminal: "1",
    gate: "42",
    scheduled: "2026-11-03T09:00:00Z",
    revised: "2026-11-03T09:15:00Z",
    actual: null,
  },
  arrival: {
    iata: "ARN",
    airportName: "Stockholm Arlanda",
    terminal: "5",
    gate: "D18",
    scheduled: "2026-11-03T12:50:00Z",
    revised: null,
    actual: null,
  },
  status: "Scheduled",
  aircraftModel: "B738",
  registration: "EI-ABC",
  fetchedAt: "2026-11-03T07:00:00Z",
  ...over,
});

test("a watched flight shows both ends with gate, terminal and delay", async ({ page }) => {
  await page.clock.install({ time: new Date("2026-11-03T12:00:00Z") });
  await mockFlightApi(page);
  await page.route("**/api/schedule/search*", (route) =>
    route.fulfill({ json: [statusRow("SK527", "Scheduled")] }),
  );
  let detailsCalled = false;
  await page.route("**/api/schedule/details*", (route) => {
    detailsCalled = true;
    const u = new URL(route.request().url());
    expect(u.searchParams.get("flight")).toBe("SK527");
    expect(u.searchParams.get("date")).toBe("2026-11-03");
    return route.fulfill({ json: detailsFixture() });
  });
  await seedWatched(page, [
    { flightNumber: "SK527", date: "2026-11-03", airport: "ARN", label: "ARN → LHR" },
  ]);
  await page.goto("/");
  await waitForMapReady(page);

  const item = page.locator(".flight-search-item");
  await expect(item).toContainText("SK527");

  // Two detail data lines (departure and arrival) plus the aircraft line.
  const dataLines = item.locator(".flight-search-detail-data");
  await expect(dataLines).toHaveCount(2);

  // Departure line: airport, times, delay, terminal, gate.
  await expect(dataLines.nth(0)).toContainText("dep STN");
  await expect(dataLines.nth(0)).toContainText("T1");
  await expect(dataLines.nth(0)).toContainText("gate 42");
  // Revised 15 min later than scheduled: the delay.
  await expect(dataLines.nth(0)).toContainText("(+15)");
  // 24 h Stockholm time like the rest of the app: 09:00Z is 10:00 CET.
  await expect(dataLines.nth(0)).toContainText("10:00 → 10:15 (+15)");
  await expect(dataLines.nth(0)).not.toContainText(/AM|PM/);

  // Arrival line: airport, terminal, gate.
  await expect(dataLines.nth(1)).toContainText("arr ARN");
  await expect(dataLines.nth(1)).toContainText("T5");
  await expect(dataLines.nth(1)).toContainText("gate D18");

  // Aircraft line.
  const acLine = item.locator(".flight-search-detail-ac");
  await expect(acLine).toContainText("B738");
  await expect(acLine).toContainText("EI-ABC");
  await expect(acLine).toContainText("Scheduled");

  // The old single-line detail is gone.
  await expect(item.locator(".flight-search-detail")).toHaveCount(0);

  // Details were fetched once on boot.
  expect(detailsCalled).toBe(true);
});

test("a 204 details falls back to the old single line", async ({ page }) => {
  await page.clock.install({ time: new Date("2026-11-03T12:00:00Z") });
  await mockFlightApi(page);
  await page.route("**/api/schedule/search*", (route) =>
    route.fulfill({ json: [statusRow("SK527", "Scheduled")] }),
  );
  // Details return 204 — no data.
  await page.route("**/api/schedule/details*", (route) => route.fulfill({ status: 204 }));
  await seedWatched(page, [
    { flightNumber: "SK527", date: "2026-11-03", airport: "ARN", label: "ARN → LHR" },
  ]);
  await page.goto("/");
  await waitForMapReady(page);

  const item = page.locator(".flight-search-item");
  await expect(item).toContainText("SK527");

  // The old single-line format: schedule detail with gate from the board.
  await expect(item.locator(".flight-search-detail")).toContainText("gate F58");
  // No detail data or aircraft lines.
  await expect(item.locator(".flight-search-detail-data")).toHaveCount(0);
  await expect(item.locator(".flight-search-detail-ac")).toHaveCount(0);
});

test("a search result that is not watched makes no details request", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await mockFlightApi(page);
  const scheduleRow = statusRow("SK527", "Scheduled");
  await page.route("**/api/schedule/search*", (route) =>
    route.fulfill({ json: [scheduleRow] }),
  );
  let detailsCalled = false;
  await page.route("**/api/schedule/details*", (route) => {
    detailsCalled = true;
    return route.fulfill({ json: detailsFixture() });
  });
  await page.goto("/");
  await waitForMapReady(page);

  // Search for the flight without watching it.
  await page.locator(".flight-search-fab").click();
  await page.getByRole("textbox", { name: "Flight number" }).fill("SK527");
  await page.locator(".flight-search-date").fill("2026-11-03");
  await page.locator(".flight-search-submit").click();

  // The search result appears, but no details request was made.
  const hit = page.locator(".flight-search-hit");
  await expect(hit).toContainText("SK527");
  await expect(hit).toContainText("Scheduled");
  expect(detailsCalled).toBe(false);
});

test("an unwatch during a watched-flights poll stays unwatched even when the poll prunes another flight", async ({ page }) => {
  // Base time: 2026-11-04 12:00Z (Stockholm local 13:00).  The finished flight
  // (SK527) landed 2026-11-03 10:00Z, over 24 h before base, so it is pruned.
  const base = new Date("2026-11-04T12:00:00Z");
  await page.clock.install({ time: base });
  await mockFlightApi(page);

  // Hold SK2112's schedule response so the poll stalls mid-resolve.
  let releaseSchedule: () => void;
  const held = new Promise<void>((r) => { releaseSchedule = r; });

  await page.route("**/api/schedule/search*", async (route) => {
    const flight = (new URL(route.request().url()).searchParams.get("flight") ?? "").toUpperCase();
    if (flight === "SK527") {
      return route.fulfill({ json: [statusRow("SK527", "Landed", {
        scheduled: "2026-11-03T09:00:00Z",
        actual: "2026-11-03T10:00:00Z",
      })] });
    }
    if (flight === "SK2112") {
      await held;
      return route.fulfill({ json: [statusRow("SK2112", "Scheduled", {
        scheduled: "2026-11-04T15:00:00Z",
      })] });
    }
    return route.fulfill({ json: [] });
  });

  await seedWatched(page, [
    { flightNumber: "SK527", date: "2026-11-03", airport: "ARN", label: "ARN → LHR" },
    { flightNumber: "SK2112", date: "2026-11-04", airport: "ARN", label: "ARN → LHR" },
  ]);

  await page.goto("/");
  await waitForMapReady(page);

  // Both flights appear at once (loaded from localStorage).
  await expect(page.locator(".flight-search-item")).toHaveCount(2);
  await expect(page.locator(".flight-search-count")).toHaveText("2");

  // Unwatch SK2112 while its schedule response is still held.
  await page.locator(".flight-search-item", { hasText: "SK2112" })
    .locator(".flight-search-remove").click();

  // Release the held response — the poll sees watchGen bumped and bails.
  releaseSchedule!();

  // SK527 survives one poll (the poll bailed before pruning it).
  await expect.poll(() => page.locator(".flight-search-item").count(), { timeout: 5_000 }).toBe(1);
  await expect(page.locator(".flight-search-item")).toContainText("SK527");

  // Advance one poll interval: the next poll prunes SK527.
  await page.clock.runFor(61_000);

  // Neither flight remains: SK2112 was unwatched, SK527 was pruned.
  await expect.poll(() => page.locator(".flight-search-item").count(), { timeout: 5_000 }).toBe(0);
  await expect(page.locator(".flight-search-count")).toHaveCount(0);
});
