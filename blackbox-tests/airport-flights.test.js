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
        assert.ok(ROUTE_FIELDS.every((field) => field in f), "every route field is there");
      }
    }
  });
}

test("GET /api/airports/flights: an unknown airport is 404, an over-long code 400", async () => {
  assert.equal((await fetch(apiUrl("/api/airports/flights?code=QQQQ"))).status, 404);
  assert.equal((await fetch(apiUrl("/api/airports/flights?code=TOOLONGCODE"))).status, 400);
});
