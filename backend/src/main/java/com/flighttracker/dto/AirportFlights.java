package com.flighttracker.dto;

import java.time.Instant;
import java.util.List;

/**
 * The tracked flights to and from one airport (GET /api/airports/flights), nearest to it first.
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
            String originAirport,
            String originAirportIata,
            String originAirportName,
            String destinationAirport,
            String destinationAirportIata,
            String destinationAirportName) {
    }
}
