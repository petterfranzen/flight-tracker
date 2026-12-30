package com.flighttracker.service.enrichment;

import com.flighttracker.model.Airport;
import com.flighttracker.repository.FlightPositionRepository;
import com.flighttracker.service.live.LiveAircraft;

import java.time.Duration;
import java.time.Instant;
import java.util.List;
import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;
import java.util.function.Predicate;

/**
 * Which leg of its route each live aircraft is on, remembered for the flight.
 *
 * <p>One report is weak evidence: a flight round closed airspace is far off
 * the direct line for hours, and an arrival turning downwind heads away from
 * its destination. So a leg that has fitted this aircraft under this callsign
 * holds until something contradicts it: another callsign, a landing (the next
 * leg starts at the next take-off, so on the ground it is still the leg just
 * flown), the ground at an airport the leg doesn't touch, or {@link #ASTRAY_FOR} of reports that say it is going elsewhere.
 *
 * <p>In memory only. After a restart the first report decides alone, by
 * {@link RouteFit#legFor}.
 */
final class FlightLegs {

    /** Longer than a holding pattern, a downwind leg or a detour round weather. */
    static final Duration ASTRAY_FOR = Duration.ofMinutes(30);
    /** A jet's cruising speed, for how soon a silent aircraft can be at its destination. */
    private static final double CRUISE_MS = 250;

    /** {@code codes} are the route's airports; {@code astraySince} is null while the reports agree with the leg. */
    private record Held(String callsign, List<String> codes, int leg, LiveAircraft last, Instant astraySince) {

        boolean isFor(String otherCallsign, List<String> otherCodes) {
            return callsign.equals(otherCallsign) && codes.equals(otherCodes);
        }
    }

    private final Map<String, Held> byIcao24 = new ConcurrentHashMap<>();

    /**
     * The leg this aircraft is on, or {@link RouteFit#NONE}; takes its latest
     * report into account the first time it is seen. No airports: the callsign
     * has no route, and whatever was remembered of an earlier flight goes.
     */
    int legOf(String callsign, List<String> codes, List<Airport> calls, LiveAircraft a) {
        Held held = byIcao24.compute(a.icao24(), (icao24, before) -> {
            if (before == null || !before.isFor(callsign, codes)) {
                return start(callsign, codes, RouteFit.legFor(calls, a), a);
            }
            return a.observedAt().isAfter(before.last().observedAt()) ? next(before, calls, a) : before;
        });
        return held == null ? RouteFit.NONE : held.leg();
    }

    void keepOnly(Predicate<String> icao24) {
        byIcao24.keySet().removeIf(icao24.negate());
    }

    private static Held start(String callsign, List<String> codes, int leg, LiveAircraft a) {
        return leg == RouteFit.NONE ? null : new Held(callsign, codes, leg, a, null);
    }

    private static Held next(Held held, List<Airport> calls, LiveAircraft a) {
        if (silentPastItsArrival(held, calls, a)) {
            return start(held.callsign(), held.codes(), RouteFit.legFor(calls, a), a);
        }
        if (tookOffAgain(held.last(), a) && arrived(calls, held)) {
            int following = held.leg() + 1;
            int leg = RouteFit.fits(calls, following, a) ? following : RouteFit.legFor(calls, a);
            return start(held.callsign(), held.codes(), leg, a);
        }
        if (a.onGround() && !RouteFit.fits(calls, held.leg(), a)) {
            return start(held.callsign(), held.codes(), RouteFit.legFor(calls, a), a);
        }
        if (a.onGround() || !isAstray(calls, held.leg(), a)) {
            return new Held(held.callsign(), held.codes(), held.leg(), a, null);
        }
        Instant since = held.astraySince() == null ? a.observedAt() : held.astraySince();
        if (Duration.between(since, a.observedAt()).compareTo(ASTRAY_FOR) >= 0) {
            return start(held.callsign(), held.codes(), RouteFit.legFor(calls, a), a);
        }
        return new Held(held.callsign(), held.codes(), held.leg(), a, since);
    }

    /**
     * In the air after a report from the ground, or after a silence that began
     * low: ground coverage is patchy, so many landings are never seen (the same
     * rule as FlightPositionRepository.findCurrentLegTakeoffTime).
     */
    private static boolean tookOffAgain(LiveAircraft last, LiveAircraft a) {
        if (a.onGround()) return false;
        if (last.onGround()) return true;
        return silentMinutes(last, a) >= FlightPositionRepository.LEG_GAP_MINUTES
                && wasLow(last);
    }

    /**
     * Unheard for so long that it can have flown on to its destination, landed
     * and left again: outside coverage a flight number's outbound and return
     * flights look like one.
     */
    private static boolean silentPastItsArrival(Held held, List<Airport> calls, LiveAircraft a) {
        if (a.onGround() || held.last().onGround()) return false;
        double minutesToGo = RouteFit.distanceM(calls.get(held.leg() + 1), held.last()) / CRUISE_MS / 60;
        return silentMinutes(held.last(), a) >= minutesToGo + FlightPositionRepository.LEG_GAP_MINUTES
                && !wasLow(held.last());
    }

    private static long silentMinutes(LiveAircraft last, LiveAircraft a) {
        return Duration.between(last.observedAt(), a.observedAt()).toMinutes();
    }

    private static boolean wasLow(LiveAircraft last) {
        return last.altitudeM() != null && last.altitudeM() < FlightPositionRepository.LEG_GAP_MAX_ALTITUDE_M;
    }

    /** Whether the last report was at the leg's destination rather than still at its origin or somewhere between. */
    private static boolean arrived(List<Airport> calls, Held held) {
        double toDestination = RouteFit.distanceM(calls.get(held.leg() + 1), held.last());
        return toDestination <= RouteFit.AT_AIRPORT_M
                && toDestination < RouteFit.distanceM(calls.get(held.leg()), held.last());
    }

    /** Outside the leg altogether, or flying away from its destination and towards another leg's. */
    private static boolean isAstray(List<Airport> calls, int leg, LiveAircraft a) {
        if (!RouteFit.fits(calls, leg, a)) return true;
        return !RouteFit.isAhead(calls.get(leg + 1), a)
                && RouteFit.legs(calls).anyMatch(other -> other != leg
                        && RouteFit.fits(calls, other, a) && RouteFit.isAhead(calls.get(other + 1), a));
    }
}
