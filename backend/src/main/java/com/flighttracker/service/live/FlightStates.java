package com.flighttracker.service.live;

import com.flighttracker.dto.FlightStatus;
import com.flighttracker.dto.FlightStatus.State;
import com.flighttracker.service.LiveVisibilityWindows;
import com.flighttracker.service.coverage.LastSeenAirport;
import com.flighttracker.service.coverage.RunwayIndex;
import com.flighttracker.service.coverage.TrackState;
import com.flighttracker.service.enrichment.AircraftEnrichmentService;
import com.flighttracker.service.enrichment.Route;
import org.springframework.stereotype.Component;

import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.util.EnumSet;
import java.util.Set;

/**
 * The one place that decides what a live aircraft's flight is doing: the search, the airport sheet,
 * the aircraft's panel and the watched flights all show this answer. From memory only, no calls out.
 */
@Component
public class FlightStates {

    /** Not heard from for this long, an aircraft is quiet; the frontend's limit too (STALE_POSITION_WARN_MS). */
    static final Duration QUIET_AFTER = Duration.ofMinutes(10);

    /** Said by a provider or inferred, also for an aircraft whose last report was still from the air. */
    private static final Set<TrackState> LANDED =
            EnumSet.of(TrackState.LANDED_INFERRED, TrackState.LANDED_CONFIRMED, TrackState.AT_GATE);

    private final LiveStateStore liveStateStore;
    private final AircraftEnrichmentService enrichmentService;
    private final LastSeenAirport lastSeenAirport;
    private final Clock clock;

    public FlightStates(LiveStateStore liveStateStore, AircraftEnrichmentService enrichmentService,
                        LastSeenAirport lastSeenAirport, Clock clock) {
        this.liveStateStore = liveStateStore;
        this.enrichmentService = enrichmentService;
        this.lastSeenAirport = lastSeenAirport;
        this.clock = clock;
    }

    public FlightStatus of(LiveAircraft a) {
        Route route = enrichmentService.knownRoute(a.icao24(), a.callsign()).orElse(null);
        return statusOf(a, stateOf(a, route, clock.instant()));
    }

    FlightStatus statusOf(LiveAircraft a, State state) {
        return new FlightStatus(state, lastSeenAirport.codeFor(a), a.observedAt());
    }

    /** @param route the route known for its callsign, or null */
    State stateOf(LiveAircraft a, Route route, Instant now) {
        if (LANDED.contains(liveStateStore.stateOf(a))) return State.LANDED;
        if (a.onGround()) return State.ON_GROUND;
        Duration silence = Duration.between(a.observedAt(), now);
        boolean longSilent = silence.compareTo(LiveVisibilityWindows.ACTIVE_TRAFFIC_WINDOW) > 0;
        Long minutes = minutesLeft(a, route, now);
        if (minutes != null && isDue(a, route, minutes, silence)) return longSilent ? State.UNKNOWN : State.SHOULD_BE_LANDING;
        if (!quiet(silence)) return State.IN_AIR;
        // Hours on and with no way to tell when it is due, it may be anywhere.
        return longSilent && minutes == null ? State.UNKNOWN : State.QUIET;
    }

    static boolean quiet(Duration silence) {
        return silence.compareTo(QUIET_AFTER) > 0;
    }

    private static boolean isDue(LiveAircraft a, Route route, long minutes, Duration silence) {
        return (a.gap() != null || quiet(silence))
                && (minutes <= 0 || quiet(silence) && minutesFromLastReport(a, route) <= silence.toMinutes());
    }

    /**
     * The dossier's ETA, or null when it isn't known. A quiet aircraft without an estimated position
     * still stands where it was last heard from, so the time since then comes off.
     */
    static Long minutesLeft(LiveAircraft a, Route route, Instant now) {
        // Back to where it started, the distance says nothing about when it lands.
        if (route == null || route.destinationAirport() == null
                || route.destinationAirport().equals(route.originAirport())) return null;
        Long minutes = EtaEstimate.minutes(LiveStateStore.toFlightPosition(a),
                route.destinationAirportLat(), route.destinationAirportLon());
        Duration silence = Duration.between(a.observedAt(), now);
        boolean atLastReport = a.estimatedLatitude() == null;
        return minutes != null && atLastReport && quiet(silence) ? Long.valueOf(minutes - silence.toMinutes()) : minutes;
    }

    /**
     * Minutes to the airport when last heard from. Dead reckoning follows the last heading, so one
     * that turned towards the airport later is estimated beside it and never gets there.
     */
    private static long minutesFromLastReport(LiveAircraft a, Route route) {
        double metres = RunwayIndex.distanceM(route.destinationAirportLat(), route.destinationAirportLon(), a.latitude(), a.longitude());
        return Math.round(metres / a.velocityMs() / 60);
    }
}
