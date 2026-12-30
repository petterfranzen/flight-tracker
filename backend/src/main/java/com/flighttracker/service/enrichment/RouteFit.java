package com.flighttracker.service.enrichment;

import com.flighttracker.model.Airport;
import com.flighttracker.service.coverage.RunwayIndex;
import com.flighttracker.service.live.LiveAircraft;

import java.util.List;
import java.util.stream.IntStream;

/**
 * Which leg of a published route an aircraft can be on, judged by one report
 * alone. Published routes are schedules: flight numbers get reused and a file
 * can be out of date, so a route the aircraft is nowhere near is not shown.
 * {@link FlightLegs} adds what earlier reports of the same flight said.
 *
 * <p>{@code calls} are always the route's airports in order, null for an
 * unknown one; leg {@code i} goes from {@code calls[i]} to {@code calls[i + 1]},
 * and a leg to or from an unknown airport never fits.
 */
final class RouteFit {

    static final int NONE = -1;

    /** Flying by way of the aircraft may make the leg this much longer (airways, weather) ... */
    static final double MAX_DETOUR = 1.2;
    /** ... or this much on a long leg, where flights go round closed airspace (Europe to East Asia: up to 1.46) ... */
    static final double MAX_DETOUR_LONG = 1.5;
    static final double LONG_LEG_M = 5_000_000;
    /** ... plus this, for the turns near an airport and for short legs. */
    static final double SLACK_M = 100_000;
    /** This close to an airport the aircraft is arriving there or has just left. */
    static final double NEAR_AIRPORT_M = 50_000;
    /** On the ground further than this from both ends, the aircraft has landed somewhere else. */
    static final double AT_AIRPORT_M = 100_000;
    /** Climbing or descending faster than this is not levelling off. */
    private static final double CLIMB_MS = 1.5;

    private RouteFit() {
    }

    /**
     * The one leg this aircraft fits, or {@link #NONE} when it fits none, or
     * several and nothing tells them apart.
     */
    static int legFor(List<Airport> calls, LiveAircraft a) {
        int[] fitting = legs(calls).filter(i -> fits(calls, i, a)).toArray();
        if (fitting.length < 2) return fitting.length == 0 ? NONE : fitting[0];
        int[] here = near(calls, fitting, a);
        if (a.onGround()) return here.length == 1 ? here[0] : NONE;
        if (a.verticalRateMs() != null && Math.abs(a.verticalRateMs()) >= CLIMB_MS) {
            // Beside a stop the heading says little (a departure turns, an arrival
            // flies downwind); climbing away or coming down says which leg it is.
            boolean climbing = a.verticalRateMs() > 0;
            int[] matching = IntStream.of(here)
                    .filter(i -> isNear(calls.get(climbing ? i : i + 1), a)).toArray();
            if (matching.length == 1) return matching[0];
        }
        return a.headingDeg() == null ? NONE : smallestDetourAhead(calls, fitting, a);
    }

    static boolean fits(List<Airport> calls, int leg, LiveAircraft a) {
        if (leg < 0 || leg + 1 >= calls.size()) return false;
        Airport from = calls.get(leg);
        Airport to = calls.get(leg + 1);
        if (!located(from) || !located(to) || from.icaoCode().equals(to.icaoCode())) return false;
        if (a.onGround()) return Math.min(distanceM(from, a), distanceM(to, a)) <= AT_AIRPORT_M;
        double direct = RunwayIndex.distanceM(from.latitude(), from.longitude(), to.latitude(), to.longitude());
        double maxDetour = direct >= LONG_LEG_M ? MAX_DETOUR_LONG : MAX_DETOUR;
        return distanceM(from, a) + distanceM(to, a) <= maxDetour * direct + SLACK_M;
    }

    /** False only when the aircraft is known to head away from the airport. */
    static boolean isAhead(Airport to, LiveAircraft a) {
        if (a.headingDeg() == null) return true;
        double lat1 = Math.toRadians(a.latitude());
        double lat2 = Math.toRadians(to.latitude());
        double dLon = Math.toRadians(to.longitude() - a.longitude());
        double bearing = Math.atan2(Math.sin(dLon) * Math.cos(lat2),
                Math.cos(lat1) * Math.sin(lat2) - Math.sin(lat1) * Math.cos(lat2) * Math.cos(dLon));
        return Math.cos(bearing - Math.toRadians(a.headingDeg())) >= 0;
    }

    static double distanceM(Airport airport, LiveAircraft a) {
        return RunwayIndex.distanceM(airport.latitude(), airport.longitude(), a.latitude(), a.longitude());
    }

    static IntStream legs(List<Airport> calls) {
        return IntStream.range(0, calls.size() - 1);
    }

    private static boolean located(Airport airport) {
        return airport != null && airport.latitude() != null && airport.longitude() != null;
    }

    private static boolean isNear(Airport airport, LiveAircraft a) {
        return distanceM(airport, a) <= NEAR_AIRPORT_M;
    }

    /** Those of the legs that start or end where the aircraft is. */
    private static int[] near(List<Airport> calls, int[] legs, LiveAircraft a) {
        return IntStream.of(legs).filter(i -> isNear(calls.get(i), a) || isNear(calls.get(i + 1), a)).toArray();
    }

    /** With stops, an out-and-back flight fits both ways: only a leg whose destination is ahead counts. */
    private static int smallestDetourAhead(List<Airport> calls, int[] legs, LiveAircraft a) {
        int best = NONE;
        double bestM = Double.MAX_VALUE;
        for (int i : legs) {
            double detourM = distanceM(calls.get(i), a) + distanceM(calls.get(i + 1), a)
                    - RunwayIndex.distanceM(calls.get(i).latitude(), calls.get(i).longitude(),
                            calls.get(i + 1).latitude(), calls.get(i + 1).longitude());
            if (detourM < bestM && isAhead(calls.get(i + 1), a)) {
                best = i;
                bestM = detourM;
            }
        }
        return best;
    }
}
