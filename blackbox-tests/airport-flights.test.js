import { test } from "node:test";
import assert from "node:assert/strict";
import { apiUrl } from "./support/config.js";

// GET /api/airports/flights: the tracked flights to and from one airport.
// What is in the air depends on the instance, so these check the contract.

const ROUTE_FIELDS = ["originAirport", "originAirportIata", "originAirportName", "destinationAirport", "destinationAirportIata", "destinationAirportName"];

for (const code of ["ARN", "essa"]) {
  test(`GET /api/airports/flights?code=${code} answers capped lists and their full counts`, async () => {
    const res = await fetch(apiUrl(`/api/airports/flights?code=${code}`));
    assert.equal(res.status, 200);
    const body = await res.json();
    for (const [flights, count, end] of [
      [body.departures, body.departureCount, "originAirport"],
      [body.arrivals, body.arrivalCount, "destinationAirport"],
    ]) {
      assert.ok(Array.isArray(flights));
      assert.equal(flights.length, Math.min(count, 20));
      for (const f of flights) {
        assert.equal(f[end], "ESSA");
        assert.equal(typeof f.latitude, "number");
        assert.equal(typeof f.onGround, "boolean");
        assert.equal(typeof f.atAirport, "boolean");
        assert.equal(typeof f.landed, "boolean");
        assert.ok("etaMinutes" in f);
        assert.equal(typeof f.due, "boolean");
        assert.ok(["ON_GROUND", "IN_AIR", "QUIET", "SHOULD_BE_LANDING", "LANDED", "UNKNOWN"].includes(f.flightStatus.state), "it says what the flight is doing");
        assert.equal(f.flightStatus.lastHeardAt, f.observedAt);
        assert.notEqual(f.originAirport, f.destinationAirport, "a flight back to where it started is not listed");
        assert.ok(ROUTE_FIELDS.every((field) => field in f), "every route field is there");
      }
    }
    // Soonest first, those without an ETA after them, what is on the ground last. The due ones
    // stand first or after the last ETA, by when they were heard from.
    const ranks = body.arrivals.filter((f) => !f.due).map((f) => (f.onGround || f.landed ? Infinity : (f.etaMinutes ?? Number.MAX_VALUE)));
    assert.deepEqual(ranks, ranks.toSorted((a, b) => (a < b ? -1 : a > b ? 1 : 0)));
    const firstWithout = body.arrivals.findIndex((f) => !f.due && f.etaMinutes === null);
    if (firstWithout >= 0) assert.ok(body.arrivals.slice(firstWithout).every((f) => !f.due), "none due after the first without an ETA");
    for (const f of body.arrivals.filter((f) => f.due)) assert.equal(f.etaMinutes, null);
    assert.ok(body.departures.every((f) => !f.due), "a departure is never due");
    for (const f of body.arrivals.filter((f) => f.onGround || f.landed).concat(body.departures)) assert.equal(f.etaMinutes, null);
  });
}

test("GET /api/airports/flights: an unknown airport is 404, an over-long code 400", async () => {
  assert.equal((await fetch(apiUrl("/api/airports/flights?code=QQQQ"))).status, 404);
  assert.equal((await fetch(apiUrl("/api/airports/flights?code=TOOLONGCODE"))).status, 400);
});

// GET /api/airports/search: the one airport a search text means, as a list.
test("GET /api/airports/search finds an airport by code and by name", async () => {
  for (const q of ["arn", "ESSA", "Arlanda"]) {
    const res = await fetch(apiUrl(`/api/airports/search?q=${q}`));
    assert.equal(res.status, 200);
    const found = await res.json();
    assert.deepEqual(found.map((a) => a.iataCode), ["ARN"], q);
    assert.equal(typeof found[0].latitude, "number");
  }
});

test("GET /api/airports/search knows other common names, and letters without accents", async () => {
  for (const [q, code] of [["Gothenburg", "GOT"], ["goteborg", "GOT"], ["Copenhagen", "CPH"], ["Munich", "MUC"], ["München", "MUC"], ["münch", "MUC"], ["Monaco", "NCE"], ["Zurich", "ZRH"]]) {
    const found = await (await fetch(apiUrl(`/api/airports/search?q=${encodeURIComponent(q)}`))).json();
    assert.deepEqual(found.map((a) => a.iataCode), [code], q);
  }
});

test("GET /api/airports/search: a city's name is the city, also where it spells another airport's code", async () => {
  for (const [q, code] of [["Kobe", "UKB"], ["Palu", "PLW"], ["Lima", "LIM"], ["Wien", "VIE"], ["Venice", "VCE"], ["London", "LHR"]]) {
    const found = await (await fetch(apiUrl(`/api/airports/search?q=${q}`))).json();
    assert.deepEqual(found.map((a) => a.iataCode), [code], q);
  }
});

test("GET /api/airports/search goes on past a code no airport sheet can open", async () => {
  const found = await (await fetch(apiUrl("/api/airports/search?q=Lima"))).json();
  assert.deepEqual(found.map((a) => a.iataCode), ["LIM"]);
});

test("GET /api/airports/search: no match or one letter is an empty list, over-long text a 400", async () => {
  for (const q of ["zzqqxx", "a"]) {
    assert.deepEqual(await (await fetch(apiUrl(`/api/airports/search?q=${q}`))).json(), [], q);
  }
  assert.equal((await fetch(apiUrl(`/api/airports/search?q=${"A".repeat(65)}`))).status, 400);
});
