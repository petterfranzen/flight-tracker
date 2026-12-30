package com.flighttracker.dto;

import com.fasterxml.jackson.annotation.JsonUnwrapped;
import com.flighttracker.model.FlightPosition;

/**
 * One /api/flights/search result: the position's own fields plus the route already known for its
 * callsign (named as in AircraftDossier), all null when none is, and what we already know of the
 * aircraft itself: any of its registration, type and airline may be null. {@code flightStatus} says what the flight is doing.
 */
public record LiveFlight(
        @JsonUnwrapped FlightPosition position,
        String originAirport,
        String originAirportIata,
        String originAirportName,
        String destinationAirport,
        String destinationAirportIata,
        String destinationAirportName,
        String registration,
        String model,
        String operator,
        FlightStatus flightStatus) {
}
