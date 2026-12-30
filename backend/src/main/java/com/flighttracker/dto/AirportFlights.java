package com.flighttracker.dto;

import java.time.Instant;
import java.util.List;

/**
 * The tracked flights to and from one airport (GET /api/airports/flights): arrivals soonest first,
 * departures nearest first, and in both lists what is on the ground last (AirportFlightsService.LIST_ORDER).
 * The lists are capped; the counts are not.
 */
public record AirportFlights(
        List<Flight> departures,
        int departureCount,
        List<Flight> arrivals,
        int arrivalCount) {

    /**
     * @param atAirport within a few kilometres of the airport asked about: with {@code onGround},
     *                  whether the aircraft stands there or somewhere else
     * @param landed     known or inferred to have landed, although its last report was from the air
     * @param etaMinutes minutes to landing, the dossier's own figure; only for an arrival in the air,
     *                   and null when it isn't known or the aircraft is due
     * @param due        nothing heard lately (since {@code observedAt}) from an arrival that by the
     *                   estimate has reached the airport: it should be landing, or have landed
     * @param flightStatus what the flight is doing, in the words every other place uses
     */
    public record Flight(
            String icao24,
            String callsign,
            Instant observedAt,
            double latitude,
            double longitude,
            Double headingDeg,
            boolean onGround,
            boolean atAirport,
            boolean landed,
            Long etaMinutes,
            boolean due,
            FlightStatus flightStatus,
            String originAirport,
            String originAirportIata,
            String originAirportName,
            String destinationAirport,
            String destinationAirportIata,
            String destinationAirportName) {
    }
}
