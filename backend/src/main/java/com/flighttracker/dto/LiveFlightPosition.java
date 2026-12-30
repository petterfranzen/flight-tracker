package com.flighttracker.dto;

import com.fasterxml.jackson.annotation.JsonUnwrapped;
import com.flighttracker.model.FlightPosition;
import com.flighttracker.service.FlightPhaseClassifier.FlightPhase;

/**
 * /api/flights/{icao24}/live: the position's own fields and the phase they add up to. In one
 * answer, so the panel never shows the phase of one report beside the vertical rate of another.
 */
public record LiveFlightPosition(@JsonUnwrapped FlightPosition position, FlightPhase flightPhase) {
}
