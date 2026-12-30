import type { ScheduledFlight } from "../api/flightApi";
import type { FlightStatus } from "../types/flight";
import { boardRemark, landedText } from "../watchStatus";
import { formatAgo } from "./formatAgo";

/**
 * The words for what a flight is doing. The server decides the state (FlightStates.java) and every
 * place that shows it reads its text here: the search, the airport sheet, the plane's panel and the
 * watched flights. NOT_LEFT has no text of its own: only the timetable knows such a flight, so its
 * status is shown as it stands.
 */
const TEXTS: Record<Exclude<FlightStatus["state"], "NOT_LEFT">, (airport: string, ago: string) => string> = {
  ON_GROUND: (airport) => `On the ground${airport}`,
  IN_AIR: () => "In the air now",
  QUIET: (_, ago) => `In the air, last heard ${ago}`,
  SHOULD_BE_LANDING: (_, ago) => `Should be landing, last heard ${ago}`,
  LANDED: () => "Landed",
  UNKNOWN: (airport, ago) => `Last seen${airport} ${ago}`,
};

/** Null when no aircraft is known for the flight. */
export function flightStateText(status: FlightStatus | null | undefined, nowMs: number): string | null {
  if (!status?.lastHeardAt || status.state === "NOT_LEFT") return null;
  return TEXTS[status.state](status.airport ? ` at ${status.airport}` : "", formatAgo(status.lastHeardAt, nowMs));
}

/**
 * A timetable row's status. The board can lag the plane, so once an aircraft is known its state is
 * shown, with what the board adds to it: "Boarding", "Cancelled", the time it landed. While we still
 * count the plane as in the air, that time is given as the timetable's.
 */
export function scheduledFlightText(f: ScheduledFlight | null, boardStatus: string | null, nowMs: number): string | null {
  const state = flightStateText(f?.flightStatus, nowMs);
  if (state === null) return boardStatus;
  const landed = landedText(f);
  if (landed && f!.airborne) return `${state} · timetable: ${landed}`;
  if (landed) return f!.flightStatus!.state === "LANDED" ? `L${landed.slice(1)}` : `${state} · ${landed}`;
  const remark = boardRemark(boardStatus);
  return remark ? `${state} · ${remark}` : state;
}
