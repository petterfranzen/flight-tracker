package com.flighttracker.service.schedule;

import com.flighttracker.dto.FlightStatus;

import java.time.Instant;

/**
 * One row of a Swedavia board, as the flight search returns it. The times are those of the Swedavia
 * airport ({@code airport}): arrival times for an arrivals board, departure times for a departures board.
 * {@code icao24} is set once a live aircraft is known for the flight (PlaneOfFlight), {@code airborne}
 * is true while nothing says that it is down, and {@code flightStatus} says what the flight is doing.
 */
public record ScheduledFlight(String flightNumber, String callsign, String direction, String airport,
                              String departureIata, String arrivalIata,
                              Instant scheduled, Instant estimated, Instant actual,
                              String gate, String terminal, String statusCode, String status,
                              String icao24, boolean airborne, FlightStatus flightStatus) {

    /** The best time we have: actual, else estimated, else scheduled. */
    public Instant bestTime() {
        return actual != null ? actual : estimated != null ? estimated : scheduled;
    }

    public boolean isArrival() {
        return "arrivals".equals(direction);
    }

    public ScheduledFlight withLive(String liveIcao24, FlightStatus live) {
        return new ScheduledFlight(flightNumber, callsign, direction, airport, departureIata, arrivalIata,
                scheduled, estimated, actual, gate, terminal, statusCode, status, liveIcao24, live.airborne(), live);
    }
}
