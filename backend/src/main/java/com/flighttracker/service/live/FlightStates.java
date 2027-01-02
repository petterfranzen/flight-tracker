package com.flighttracker.service.live;

import com.flighttracker.dto.FlightStatus;
import com.flighttracker.dto.FlightStatus.State;
import com.flighttracker.model.FlightPosition;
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

    /**
     * The one rule for which live aircraft are still shown as flying: the map and the airport lists
     * both use it. In the air and silent for longer than ACTIVE_TRAFFIC_WINDOW, one stays only while
     * its route is known and says that it is not there yet; most of the others have landed. One that
     * last reported from the ground is not affected. STALE_AIRBORNE_BOUND is the outer limit, here
     * as for the live aircraft. Search, the watched flights and a link still find the others.
     */
    public boolean onMap(LiveAircraft a) {
        Instant now = clock.instant();
        // The route is only looked up for the few that it decides.
        if (a.onGround() || !longSilent(a, now)) return true;
        return onMap(a, stateOf(a, enrichmentService.knownRoute(a.icao24(), a.callsign()).orElse(null), now), now);
    }

    /** @param state its {@link #stateOf} at {@code now} */
    static boolean onMap(LiveAircraft a, State state, Instant now) {
        return a.onGround() || !longSilent(a, now)
                || (state == State.QUIET && a.observedAt().isAfter(now.minus(LiveVisibilityWindows.STALE_AIRBORNE_BOUND)));
    }

    /**
     * Where to show an aircraft that was asked for by name: like the map while it is on it, and
     * otherwise where it was last heard from, since the estimate has run on for hours by then.
     */
    public FlightPosition positionOf(LiveAircraft a) {
        return LiveStateStore.toFlightPosition(onMap(a) ? a : a.withoutEstimatedPosition());
    }

    FlightStatus statusOf(LiveAircraft a, State state) {
        return new FlightStatus(state, lastSeenAirport.codeFor(a), a.observedAt());
    }

    /** @param route the route known for its callsign, or null */
    State stateOf(LiveAircraft a, Route route, Instant now) {
        if (LANDED.contains(liveStateStore.stateOf(a))) return State.LANDED;
        if (a.onGround()) return State.ON_GROUND;
        Duration silence = Duration.between(a.observedAt(), now);
        boolean longSilent = longSilent(a, now);
        Long minutes = minutesLeft(a, route, now);
        if (minutes != null && isDue(a, route, minutes, silence)) return longSilent ? State.UNKNOWN : State.SHOULD_BE_LANDING;
        if (!quiet(silence)) return State.IN_AIR;
        // Hours on and with no way to tell when it is due, it may be anywhere.
        return longSilent && minutes == null ? State.UNKNOWN : State.QUIET;
    }

    static boolean longSilent(LiveAircraft a, Instant now) {
        return !a.observedAt().isAfter(now.minus(LiveVisibilityWindows.ACTIVE_TRAFFIC_WINDOW));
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
