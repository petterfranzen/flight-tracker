package com.flighttracker.service.enrichment;

import com.flighttracker.model.Airport;
import com.flighttracker.service.coverage.RunwayIndex;
import com.flighttracker.service.live.LiveAircraft;

import java.util.ArrayList;
import java.util.List;
import java.util.Optional;

/**
 * Which leg of a published route an aircraft can be on, judged by where it
 * is. Published routes are schedules: flight numbers get reused and a file
 * can be out of date, so a route the aircraft is nowhere near is not shown.
 */
final class RouteFit {

    /** Flying by way of the aircraft may make the leg this much longer (airways, weather) ... */
    static final double MAX_DETOUR = 1.2;
    /** ... plus this, for the turns near an airport and for short legs. */
    static final double SLACK_M = 100_000;

    private record Leg(Airport from, Airport to, double detourM) {
    }

    private RouteFit() {
    }

    /**
     * The one leg this aircraft fits, or empty when it fits none, or several
     * and nothing tells them apart. {@code calls} are the route's airports in
     * order; an unknown airport is null, and a leg to or from it never fits.
     */
    static Optional<Route> legFor(List<Airport> calls, LiveAircraft a) {
        List<Leg> fitting = new ArrayList<>(1);
        for (int i = 1; i < calls.size(); i++) {
            Leg leg = leg(calls.get(i - 1), calls.get(i), a);
            if (leg != null) fitting.add(leg);
        }
        return pick(fitting, a).map(leg -> new Route(
                leg.from.icaoCode(), leg.from.name(), leg.from.latitude(), leg.from.longitude(),
                leg.to.icaoCode(), leg.to.name(), leg.to.latitude(), leg.to.longitude()));
    }

    private static Leg leg(Airport from, Airport to, LiveAircraft a) {
        if (!located(from) || !located(to) || from.icaoCode().equals(to.icaoCode())) return null;
        double direct = RunwayIndex.distanceM(from.latitude(), from.longitude(), to.latitude(), to.longitude());
        double flown = RunwayIndex.distanceM(from.latitude(), from.longitude(), a.latitude(), a.longitude())
                + RunwayIndex.distanceM(a.latitude(), a.longitude(), to.latitude(), to.longitude());
        return flown <= MAX_DETOUR * direct + SLACK_M ? new Leg(from, to, flown - direct) : null;
    }

    private static boolean located(Airport airport) {
        return airport != null && airport.latitude() != null && airport.longitude() != null;
    }

    /**
     * With stops, an out-and-back flight fits both ways and one near a stop
     * fits the leg on each side of it: the aircraft's heading rules out a leg
     * whose destination is behind it, then the smallest detour wins.
     */
    private static Optional<Leg> pick(List<Leg> fitting, LiveAircraft a) {
        if (fitting.size() < 2) return fitting.stream().findFirst();
        if (a.onGround() || a.headingDeg() == null) return Optional.empty();
        return fitting.stream()
                .filter(leg -> isAhead(leg.to, a))
                .min((x, y) -> Double.compare(x.detourM, y.detourM));
    }

    private static boolean isAhead(Airport to, LiveAircraft a) {
        double lat1 = Math.toRadians(a.latitude());
        double lat2 = Math.toRadians(to.latitude());
        double dLon = Math.toRadians(to.longitude() - a.longitude());
        double bearing = Math.atan2(Math.sin(dLon) * Math.cos(lat2),
                Math.cos(lat1) * Math.sin(lat2) - Math.sin(lat1) * Math.cos(lat2) * Math.cos(dLon));
        return Math.cos(bearing - Math.toRadians(a.headingDeg())) >= 0;
    }
}
