package com.flighttracker.dto;

import java.time.Instant;

/**
 * What a flight is doing now, the same wherever it is shown: decided by FlightStates, worded by the
 * frontend's flightStateText.ts.
 *
 * @param airport     code (IATA, else ICAO) of the airport the last report was at; null when it was at none
 * @param lastHeardAt the aircraft's last report; null when no aircraft is known for the flight
 */
public record FlightStatus(State state, String airport, Instant lastHeardAt) {

    public enum State {
        /** Only the timetable knows it, and says it has yet to leave. */
        NOT_LEFT,
        ON_GROUND,
        IN_AIR,
        /** In the air when last heard from, a while ago, and not due yet. */
        QUIET,
        /** Not heard from lately, and by the estimate at its destination. */
        SHOULD_BE_LANDING,
        /** Said by a provider or inferred. */
        LANDED,
        /** Nothing heard for so long that it may well be down, or no aircraft for a flight that has left. */
        UNKNOWN
    }

    public static FlightStatus withoutAircraft(boolean left) {
        return new FlightStatus(left ? State.UNKNOWN : State.NOT_LEFT, null, null);
    }

    /** An aircraft is known for it, and nothing says that it is down. */
    public boolean airborne() {
        return lastHeardAt != null && state != State.ON_GROUND && state != State.LANDED;
    }
}
