// What a browser gets when it opens the site: the map even when it still has the
// list cookies earlier versions wrote, and the privacy page at its own address.
import assert from "node:assert/strict";
import { test } from "node:test";
import { apiUrl } from "./support/config.js";

// The page removes these cookies (frontend/src/persist.ts), so it has to load with
// them. Three lists of 3,500 bytes were the most an earlier version wrote.
const LIST_COOKIES = ["favoriteRoutes", "favoriteAircraft", "watchedFlights"]
  .map((list) => `ft_flighttracker_${list}=${"x".repeat(3_500)}`)
  .join("; ");

for (const path of ["/", "/privacy", "/sign-in-elsewhere", "/api/health"]) {
  test(`${path} answers a browser that has full list cookies`, async () => {
    const res = await fetch(apiUrl(path), { headers: { cookie: LIST_COOKIES } });
    assert.equal(res.status, 200);
    await res.arrayBuffer();
  });
}

test("/privacy is the privacy page itself, not the map's shell", async () => {
  const res = await fetch(apiUrl("/privacy"));
  assert.equal(res.status, 200);
  assert.match(res.headers.get("content-type") ?? "", /^text\/html/);
  const html = await res.text();
  assert.match(html, /<h1>Privacy<\/h1>/);
  assert.match(html, /privacy@marblehouse\.tech/);
});

test("/sign-in-elsewhere is a page itself, not the map's shell", async () => {
  const res = await fetch(apiUrl("/sign-in-elsewhere"));
  assert.equal(res.status, 200);
  assert.match(res.headers.get("content-type") ?? "", /^text\/html/);
  assert.match(await res.text(), /<h1>Not signed in here<\/h1>/);
});
