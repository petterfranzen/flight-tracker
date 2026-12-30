import { expect, test } from "@playwright/test";
import { mayStillTakeOff, sharedFlight, type PlaneReports, type Report } from "../src/selection/sharedFlight";

// Which flight a link means: the one in the air when it was shared or, if none
// was, the first with that callsign to take off within 12 hours after. A table,
// pure and map-free; what the page does with the answer is in links.spec.ts.

const FLIGHT = "SAS130";
const NAMED = "4aad15";
const OTHER = "4aaaaa";
const at = (time: string): number => Date.parse(`2026-12-${time.replace(" ", "T")}:00Z`);

type Move = [from: string, to: string, callsign?: string | null];

/** A plane's reports every six minutes: in the air during its flights, at the gate for an hour before and after. */
function plane(icao24: string, ...flights: Move[]): PlaneReports {
  const reports: Report[] = [];
  const report = (ms: number, callsign: string | null, onGround: boolean, altitudeM: number): void => {
    reports.push({ observedAt: new Date(ms).toISOString(), callsign, onGround, altitudeM });
  };
  const step = 6 * 60_000;
  for (const [from, to, callsign = FLIGHT] of flights) {
    for (let ms = at(from) - 10 * step; ms < at(from); ms += step) report(ms, callsign, true, 0);
    for (let ms = at(from); ms < at(to); ms += step) report(ms, callsign, false, ms - at(from) < 2 * step || at(to) - ms <= 2 * step ? 1000 : 10_000);
    for (let ms = at(to); ms < at(to) + 10 * step; ms += step) report(ms, callsign, true, 0);
  }
  return { icao24, reports };
}

const without = ({ icao24, reports }: PlaneReports, from: string, to: string): PlaneReports => ({
  icao24,
  reports: reports.filter((r) => Date.parse(r.observedAt) < at(from) || Date.parse(r.observedAt) >= at(to)),
});

interface Case {
  name: string;
  shared: string;
  planes: PlaneReports[];
  /** The plane and take-off of the flight the link means; null: none of these. */
  is: [icao24: string, tookOff: string] | null;
}

const CASES: Case[] = [
  { name: "in the air", shared: "29 14", planes: [plane(NAMED, ["29 13:30", "29 16:00"])], is: [NAMED, "29 13:30"] },
  { name: "took off later in the hour it was shared", shared: "29 14", planes: [plane(NAMED, ["29 14:54", "29 16:00"])], is: [NAMED, "29 14:54"] },
  { name: "landed earlier in the hour it was shared", shared: "29 14", planes: [plane(NAMED, ["29 13:00", "29 14:06"])], is: [NAMED, "29 13:00"] },
  { name: "at the gate before midnight, away after it", shared: "29 23", planes: [plane(NAMED, ["30 00:18", "30 02:00"])], is: [NAMED, "30 00:18"] },
  { name: "long-haul over two midnights", shared: "29 23", planes: [plane(NAMED, ["29 22:30", "31 00:30"])], is: [NAMED, "29 22:30"] },
  {
    name: "long-haul, silent over an ocean when it was shared",
    shared: "29 14",
    planes: [without(plane(NAMED, ["29 09:00", "29 20:00"]), "29 11:00", "29 18:00")],
    is: [NAMED, "29 09:00"],
  },
  {
    name: "silent over an ocean when it was shared, and not heard since",
    shared: "29 14",
    planes: [without(plane(NAMED, ["29 09:00", "29 20:00"]), "29 11:00", "30 00:00")],
    is: [NAMED, "29 09:00"],
  },
  {
    name: "daily at the same hour, the same plane: the first day's",
    shared: "29 14",
    planes: [plane(NAMED, ["29 13:30", "29 16:00"], ["30 13:30", "30 16:00"])],
    is: [NAMED, "29 13:30"],
  },
  { name: "daily at the same hour, only the next day's known", shared: "29 14", planes: [plane(OTHER, ["30 13:30", "30 16:00"])], is: null },
  {
    name: "daily, its landing never heard: the next day's is another flight",
    shared: "29 14",
    planes: [without(plane(NAMED, ["29 13:30", "29 16:00"], ["30 13:30", "30 16:00"]), "29 15:00", "30 13:30")],
    is: [NAMED, "29 13:30"],
  },
  {
    name: "twice a day, shared during the first",
    shared: "29 08",
    planes: [plane(NAMED, ["29 07:30", "29 09:00"], ["29 17:30", "29 19:00"])],
    is: [NAMED, "29 07:30"],
  },
  {
    name: "twice a day, shared at the gate before the first",
    shared: "29 06",
    planes: [plane(OTHER, ["29 17:30", "29 19:00"]), plane(NAMED, ["29 07:30", "29 09:00"])],
    is: [NAMED, "29 07:30"],
  },
  {
    name: "twice a day, shared between the two",
    shared: "29 12",
    planes: [plane(NAMED, ["29 07:30", "29 09:00"], ["29 17:30", "29 19:00"])],
    is: [NAMED, "29 17:30"],
  },
  {
    name: "twice a day by two planes, shared during the first",
    shared: "29 08",
    planes: [plane(OTHER, ["29 17:30", "29 19:00"]), plane(NAMED, ["29 07:30", "29 09:00"], ["29 12:00", "29 14:00", "SAS99"])],
    is: [NAMED, "29 07:30"],
  },
  {
    name: "another plane took over at the gate",
    shared: "29 14",
    planes: [plane(NAMED, ["29 16:00", "29 18:00", "SAS99"]), plane(OTHER, ["29 15:30", "29 17:00"])],
    is: [OTHER, "29 15:30"],
  },
  {
    name: "two planes with the callsign in the air: the one named",
    shared: "29 14",
    planes: [plane(OTHER, ["29 13:54", "29 17:00"]), plane(NAMED, ["29 13:00", "29 17:00"])],
    is: [NAMED, "29 13:00"],
  },
  { name: "delayed 11 hours", shared: "29 14", planes: [plane(NAMED, ["30 01:30", "30 03:00"])], is: [NAMED, "30 01:30"] },
  { name: "delayed 13 hours", shared: "29 14", planes: [plane(NAMED, ["30 03:30", "30 05:00"])], is: null },
  { name: "the named plane never sent a callsign", shared: "29 14", planes: [plane(NAMED, ["29 13:30", "29 16:00", null])], is: [NAMED, "29 13:30"] },
  { name: "another plane never sent a callsign", shared: "29 14", planes: [plane(OTHER, ["29 13:30", "29 16:00", null])], is: null },
  { name: "the named plane flew something else", shared: "29 14", planes: [plane(NAMED, ["29 13:30", "29 16:00", "SAS99"])], is: null },
  { name: "nothing known", shared: "29 14", planes: [{ icao24: NAMED, reports: [] }], is: null },
];

test.describe("the flight a link means", () => {
  for (const { name, shared, planes, is } of CASES) {
    test(name, () => {
      const leg = sharedFlight(FLIGHT, NAMED, at(`${shared}:00`), planes);
      expect(leg && [leg.icao24, new Date(leg.tookOff).toISOString()]).toEqual(is && [is[0], new Date(at(is[1])).toISOString()]);
    });
  }

  test("only the plane's last flight is the latest", () => {
    const twice = [plane(NAMED, ["29 07:30", "29 09:00"], ["29 17:30", "29 19:00"])];
    expect(sharedFlight(FLIGHT, NAMED, at("29 08:00"), twice)?.latest).toBe(false);
    expect(sharedFlight(FLIGHT, NAMED, at("29 12:00"), twice)?.latest).toBe(true);
  });

  test("one still at the gate can take off until 12 hours after the hour it was shared in", () => {
    expect(mayStillTakeOff(at("29 14:00"), at("30 02:59"))).toBe(true);
    expect(mayStillTakeOff(at("29 14:00"), at("30 03:00"))).toBe(false);
  });
});
