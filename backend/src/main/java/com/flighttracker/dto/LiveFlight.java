package com.flighttracker.dto;

import com.fasterxml.jackson.annotation.JsonUnwrapped;
import com.flighttracker.model.FlightPosition;

/**
 * One /api/flights/search result: the position's own fields plus the route already known for its
 * callsign (named as in AircraftDossier), all null when none is.
 */
public record LiveFlight(
        @JsonUnwrapped FlightPosition position,
        String originAirport,
        String originAirportIata,
        String originAirportName,
        String destinationAirport,
        String destinationAirportIata,
        String destinationAirportName) {
}
