package com.flighttracker.service.live;

import com.flighttracker.dto.FlightStatus;
import com.flighttracker.service.LiveVisibilityWindows;
import com.flighttracker.service.confirmation.BoardEntry;
import com.flighttracker.service.enrichment.PaddedCallsign;
import com.flighttracker.service.schedule.ScheduledFlight;
import org.springframework.stereotype.Component;

import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.util.Comparator;
import java.util.Optional;
import java.util.Set;

/**
 * Finds the live aircraft that flies a timetable's flight, and says what the flight is doing. The
 * timetable speaks only for a flight without one: once we have seen it fly, FlightStates does. A plane
 * may pad the flight number with zeros (PaddedCallsign); one with the timetable's own spelling comes first.
 */
@Component
public class PlaneOfFlight {

    /** A callsign repeats every day; only a flight within this window of now can have an aircraft. */
    public static final Duration MATCH_WINDOW = Duration.ofHours(12);

    /** A flight is not heard from under its callsign much earlier than this before it leaves. */
    private static final Duration BEFORE_DEPARTURE = Duration.ofHours(1);

    /** Nor is it down much earlier than this before its time of arrival. */
    private static final Duration BEFORE_ARRIVAL = Duration.ofHours(3);

    /** Swedavia's codes for a flight still at the gate (scheduled, plan filed, sequenced), or no code at all. */
    private static final Set<String> NOT_LEFT = Set.of("", "SCH", "FPL", "SEQ");

    private record Match(LiveAircraft aircraft, FlightStatus status, boolean exact) { }

    private static final Comparator<Match> BEST_FIRST = Comparator.comparing((Match m) -> !m.exact())
            .thenComparing(m -> !m.status().airborne())
            .thenComparing(m -> m.aircraft().observedAt(), Comparator.reverseOrder());

    private final LiveStateStore liveStateStore;
    private final FlightStates flightStates;
    private final Clock clock;

    public PlaneOfFlight(LiveStateStore liveStateStore, FlightStates flightStates, Clock clock) {
        this.liveStateStore = liveStateStore;
        this.flightStates = flightStates;
        this.clock = clock;
    }

    /** The flight with its aircraft, if there is one, and its status. */
    public ScheduledFlight addTo(ScheduledFlight f) {
        return match(f).map(m -> f.withLive(m.aircraft().icao24(), m.status()))
                .orElseGet(() -> f.withLive(null,
                        FlightStatus.withoutAircraft(!NOT_LEFT.contains(f.statusCode() == null ? "" : f.statusCode()))));
    }

    private Optional<Match> match(ScheduledFlight f) {
        Instant now = clock.instant();
        Instant when = f.bestTime();
        if (f.callsign() == null || when == null || Duration.between(when, now).abs().compareTo(MATCH_WINDOW) > 0) {
            return Optional.empty();
        }
        String callsign = BoardEntry.normalizeCallsign(f.callsign());
        return liveStateStore.liveAircraft(now.minus(LiveVisibilityWindows.STALE_AIRBORNE_BOUND),
                        now.minus(LiveVisibilityWindows.LANDED_VISIBILITY)).stream()
                .filter(a -> PaddedCallsign.sameFlight(callsign, BoardEntry.normalizeCallsign(a.callsign())))
                .map(a -> new Match(a, flightStates.of(a), callsign.equals(BoardEntry.normalizeCallsign(a.callsign()))))
                .filter(m -> isThatDays(f, m, now))
                .min(BEST_FIRST);
    }

    /**
     * Whether the aircraft flew this flight and not the one of the day before, whose callsign it can
     * keep for a day after landing. Down, it must have come down around or after the flight's time. Not
     * down, it is this one when heard from lately; otherwise an arrival can have been under way for
     * hours, a departure can't.
     */
    private static boolean isThatDays(ScheduledFlight f, Match m, Instant now) {
        LiveAircraft a = m.aircraft();
        Instant when = f.bestTime();
        String airport = m.status().airport();
        boolean arrived = a.onGround() && a.landedSince() != null
                && (f.isArrival() ? airport != null && airport.equals(f.arrivalIata())
                                  : airport == null || !airport.equals(f.departureIata()));
        if (arrived || m.status().state() == FlightStatus.State.LANDED) {
            // Parked where it landed, an aircraft may go on reporting: what counts is when it came down.
            Instant down = arrived ? a.landedSince() : a.observedAt();
            return down.isAfter(when.minus(f.isArrival() ? BEFORE_ARRIVAL : BEFORE_DEPARTURE));
        }
        return a.observedAt().isAfter(now.minus(LiveVisibilityWindows.ACTIVE_TRAFFIC_WINDOW))
                || a.observedAt().isAfter(when.minus(longestSilence(f, a, airport)));
    }

    /**
     * An arrival can have been silent for hours: under way, still where it leaves from, or diverted. One
     * that stands at any other airport has to have been there around the flight's time.
     */
    private static Duration longestSilence(ScheduledFlight f, LiveAircraft a, String airport) {
        if (!f.isArrival()) return BEFORE_DEPARTURE;
        boolean elsewhere = a.onGround() && airport != null && f.departureIata() != null && !airport.equals(f.departureIata());
        boolean rerouted = "DIV".equals(f.statusCode()) || "RER".equals(f.statusCode());
        return elsewhere && !rerouted ? BEFORE_ARRIVAL : MATCH_WINDOW;
    }
}
