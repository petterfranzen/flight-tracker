package com.flighttracker.service;

/**
 * Classifies an aircraft's current phase of flight, in two ways.
 *
 * <p>{@link #shown} is what the panel says (see {@link FlightPhases}). It
 * agrees with the vertical rate beside it: a clear rate decides, a rate near
 * zero is level, and only a rate in between, or none, is settled by the recent
 * altitude trend.
 *
 * <p>{@link #classify} is the altitude trend alone. LandingAssessment uses it
 * to presume a landing, which asks for a real change in altitude and not one
 * reading of the rate.
 */
public final class FlightPhaseClassifier {

    public enum FlightPhase {
        ON_GROUND, TAKING_OFF, CLIMBING, LEVEL, CRUISING, DESCENDING, LANDING
    }

    // Below this altitude, a climb/descent reads as the takeoff/landing
    // phase specifically rather than plain climbing/descending — roughly
    // the initial-climb/final-approach segment of a flight, comfortably
    // below any realistic cruise altitude (even a short regional hop
    // cruises well above this).
    private static final double LOW_ALTITUDE_THRESHOLD_M = 1500;

    // An altitude change smaller than this over the comparison window
    // reads as level flight rather than a genuine climb/descent — real
    // ADS-B reports drift by tens of meters tick to tick even when
    // genuinely level.
    private static final double LEVEL_TREND_THRESHOLD_M = 100;

    // Measured on 399 aircraft over two days (40,000 reports): in level flight
    // the reported rate is at most 0.65 m/s nine times out of ten and 1.6 m/s
    // nineteen out of twenty, so a rate this clear is a real climb or descent.
    private static final double CLEAR_RATE_MS = 2.5;
    private static final double NEAR_ZERO_RATE_MS = 0.5;

    // Level this high and no lower than the flight has been is cruising. Of such
    // reports, fewer than 1 in 100 were followed by a real climb within half an hour.
    static final double MIN_CRUISE_ALTITUDE_M = 3000;

    private FlightPhaseClassifier() {
    }

    /**
     * The phase to show beside the vertical rate; never CRUISING, which needs the whole flight.
     * On the ground only when the report says so: one from the air can lack its altitude, and a
     * pressure altitude is at or below zero on a high-pressure day or near an airport below sea level.
     *
     * @return null when the report has neither altitude nor vertical rate to go by
     * @param verticalRateMs  reported vertical rate, m/s, or null
     * @param recentAltitudeM an altitude reported a few minutes ago at most, or null when there is none
     */
    static FlightPhase shown(boolean onGround, Double currentAltitudeM, Double verticalRateMs, Double recentAltitudeM) {
        if (onGround) return FlightPhase.ON_GROUND;
        if (verticalRateMs == null) return currentAltitudeM == null ? null : trend(currentAltitudeM, recentAltitudeM);
        if (Math.abs(verticalRateMs) >= CLEAR_RATE_MS) return vertical(verticalRateMs > 0, currentAltitudeM);
        if (Math.abs(verticalRateMs) <= NEAR_ZERO_RATE_MS) return FlightPhase.LEVEL;
        if (currentAltitudeM == null) return FlightPhase.LEVEL;
        FlightPhase trend = trend(currentAltitudeM, recentAltitudeM);
        return trend == vertical(verticalRateMs > 0, currentAltitudeM) ? trend : FlightPhase.LEVEL;
    }

    /** Whether the rate alone doesn't settle {@link #shown}, so the recent altitude is needed. */
    static boolean needsTrend(Double verticalRateMs) {
        return verticalRateMs == null
                || Math.abs(verticalRateMs) > NEAR_ZERO_RATE_MS && Math.abs(verticalRateMs) < CLEAR_RATE_MS;
    }

    /** Whether a level aircraft is at the flight's highest altitude, give or take, and high enough to call it cruising. */
    static boolean isCruise(double altitudeM, double highestAltitudeM) {
        return altitudeM >= MIN_CRUISE_ALTITUDE_M && altitudeM > highestAltitudeM - LEVEL_TREND_THRESHOLD_M;
    }

    /**
     * @param onGround         current on_ground state — authoritative when true, but not the only signal for
     *                         landed: the feed's on_ground flag can lag the real transition by a report or two,
     *                         so a current altitude reading of zero (or missing entirely, once ADS-B loses the
     *                         aircraft at ground level) is treated as landed too rather than waiting on the flag.
     * @param currentAltitudeM current altitude, meters. Null (unknown reading) or <= 0 reads as landed — see above.
     * @param earlierAltitudeM altitude at an earlier reference point (the caller decides how far back — e.g.
     *                         AircraftController uses ~3 minutes, or the start of the current leg if it's
     *                         younger than that), meters. Null when no earlier reference point exists yet
     *                         (e.g. a flight still in its first few minutes) — reported as LEVEL rather than
     *                         guessing, since there's nothing to compare against.
     */
    public static FlightPhase classify(boolean onGround, Double currentAltitudeM, Double earlierAltitudeM) {
        if (onGround) return FlightPhase.ON_GROUND;
        if (currentAltitudeM == null || currentAltitudeM <= 0) return FlightPhase.ON_GROUND;
        return trend(currentAltitudeM, earlierAltitudeM);
    }

    private static FlightPhase trend(double currentAltitudeM, Double earlierAltitudeM) {
        if (earlierAltitudeM == null) return FlightPhase.LEVEL;

        double delta = currentAltitudeM - earlierAltitudeM;
        if (Math.abs(delta) < LEVEL_TREND_THRESHOLD_M) return FlightPhase.LEVEL;

        return vertical(delta > 0, currentAltitudeM);
    }

    private static FlightPhase vertical(boolean up, Double altitudeM) {
        boolean low = altitudeM != null && altitudeM < LOW_ALTITUDE_THRESHOLD_M;
        if (up) return low ? FlightPhase.TAKING_OFF : FlightPhase.CLIMBING;
        return low ? FlightPhase.LANDING : FlightPhase.DESCENDING;
    }
}
