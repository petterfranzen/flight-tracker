package com.flighttracker.service.agent;

import java.time.Instant;

/** Source-agnostic shape every FlightDataAgent normalises into. */
public record RawPositionReport(
        String icao24,
        String callsign,
        Instant observedAt,
        double latitude,
        double longitude,
        Double altitudeM,
        Double velocityMs,
        Double headingDeg,
        Double verticalRateMs,
        boolean onGround,
        Integer category
) {
    /** Back-compat for the call sites that predate OpenSky's extended category (index 17). */
    public RawPositionReport(String icao24, String callsign, Instant observedAt, double latitude,
                             double longitude, Double altitudeM, Double velocityMs, Double headingDeg,
                             Double verticalRateMs, boolean onGround) {
        this(icao24, callsign, observedAt, latitude, longitude, altitudeM, velocityMs, headingDeg,
                verticalRateMs, onGround, null);
    }
}
