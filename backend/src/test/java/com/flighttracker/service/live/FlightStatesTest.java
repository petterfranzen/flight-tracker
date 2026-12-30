package com.flighttracker.service.live;

import com.flighttracker.dto.FlightStatus;
import com.flighttracker.dto.FlightStatus.State;
import com.flighttracker.service.coverage.GapEstimate;
import com.flighttracker.service.coverage.LastSeenAirport;
import com.flighttracker.service.coverage.TrackState;
import com.flighttracker.service.enrichment.AircraftEnrichmentService;
import com.flighttracker.service.enrichment.Route;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.CsvSource;

import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.time.ZoneOffset;
import java.util.Optional;

import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.when;

/** The table of what a live aircraft's flight is doing. The timetable's part is in PlaneOfFlightTest, the words in flight-state.spec.ts. */
class FlightStatesTest {

    private static final Instant NOW = Instant.parse("2026-12-29T08:00:00Z");
    private static final double ARN_LAT = 59.65;
    private static final double ARN_LON = 17.92;
    /** Kilometres south of Arlanda, in degrees of latitude. */
    private static final double KM = 1 / 111.2;

    private final LiveStateStore live = mock(LiveStateStore.class);
    private final AircraftEnrichmentService enrichment = mock(AircraftEnrichmentService.class);
    private final LastSeenAirport lastSeenAirport = mock(LastSeenAirport.class);
    private final FlightStates states =
            new FlightStates(live, enrichment, lastSeenAirport, Clock.fixed(NOW, ZoneOffset.UTC));

    // At 200 m/s an aircraft covers 12 km a minute; km is the distance when last heard from, estimateKm by the estimate.
    @ParameterizedTest(name = "{0}")
    @CsvSource(nullValues = "-", textBlock = """
            # what                                        , onGround, silentMin, km   , estimateKm, track            , route, expected, onMap
            flying                                        , false   , 1        , 600  , -         , LIVE             , true , IN_AIR           , true
            flying without a known route                  , false   , 1        , 600  , -         , LIVE             , false, IN_AIR           , true
            over the runway and heard from                , false   , 1        , 5    , -         , LIVE             , true , IN_AIR           , true
            just lost sight of                            , false   , 9        , 600  , 500       , COVERAGE_LOST    , true , IN_AIR           , true
            just lost and by the estimate at the airport  , false   , 5        , 30   , 1         , COVERAGE_LOST    , true , SHOULD_BE_LANDING, true
            quiet for 20 minutes on final                 , false   , 20       , 20   , 1         , COVERAGE_LOST    , true , SHOULD_BE_LANDING, true
            quiet on final but estimated past the airport , false   , 20       , 20   , 90        , COVERAGE_LOST    , true , SHOULD_BE_LANDING, true
            quiet for 30 minutes on the way               , false   , 30       , 2000 , 1640      , COVERAGE_LOST    , true , QUIET            , true
            quiet without a known route                   , false   , 30       , 2000 , 1640      , COVERAGE_LOST    , false, QUIET            , true
            silent for 3 hours over the ocean             , false   , 180      , 5000 , 2840      , COVERAGE_LOST    , true , QUIET            , true
            silent for 3 hours without an estimate        , false   , 180      , 5000 , -         , LIVE             , true , QUIET            , true
            silent for nearly 12 hours and not due yet    , false   , 719      , 11000, 9000      , COVERAGE_LOST    , true , QUIET            , true
            silent for 12 hours and not due yet           , false   , 720      , 11000, 9000      , COVERAGE_LOST    , true , QUIET            , false
            silent for 3 hours and due long ago           , false   , 180      , 600  , -         , LIVE             , true , UNKNOWN          , false
            silent for 3 hours without a known route      , false   , 180      , 5000 , -         , COVERAGE_LOST    , false, UNKNOWN          , false
            taxiing                                       , true    , 1        , 1    , -         , ON_GROUND        , true , ON_GROUND        , true
            parked and quiet for an hour                  , true    , 60       , 1    , -         , ON_GROUND        , true , ON_GROUND        , true
            landed by inference                           , false   , 20       , 20   , 1         , LANDED_INFERRED  , true , LANDED           , true
            landed says the provider                      , false   , 5        , 20   , 1         , LANDED_CONFIRMED , true , LANDED           , true
            silent for 3 hours and landed by inference    , false   , 180      , 20   , 1         , LANDED_INFERRED  , true , LANDED           , false
            silent for 3 hours on the ground              , true    , 180      , 1    , -         , ON_GROUND        , true , ON_GROUND        , true
            at the gate                                   , true    , 5        , 1    , -         , AT_GATE          , true , LANDED           , true
            """)
    void state(String what, boolean onGround, int silentMin, double km, Double estimateKm, TrackState track,
               boolean route, State expected, boolean onMap) {
        Instant heard = NOW.minus(Duration.ofMinutes(silentMin));
        GapEstimate gap = track == TrackState.COVERAGE_LOST || track == TrackState.LANDED_INFERRED
                ? new GapEstimate(track, 0.5, 0.5, 0, 0, 1000, NOW, null, null, null, null, "test") : null;
        Double estimateLat = estimateKm == null ? null : ARN_LAT - estimateKm * KM;
        LiveAircraft a = new LiveAircraft(1L, "4ac9e3", "SAS1", heard, ARN_LAT - km * KM, ARN_LON, null,
                onGround ? 5.0 : 200.0, null, null, onGround, "opensky", null,
                estimateLat, estimateLat == null ? null : ARN_LON, estimateLat == null ? null : NOW, gap);
        when(live.stateOf(a)).thenReturn(track);
        when(lastSeenAirport.codeFor(a)).thenReturn(km < 10 ? "ARN" : null);
        when(enrichment.knownRoute(any(), any())).thenReturn(route
                ? Optional.of(new Route("KJFK", null, null, null, "ESSA", null, ARN_LAT, ARN_LON)) : Optional.empty());

        FlightStatus status = states.of(a);

        assertThat(status).isEqualTo(new FlightStatus(expected, km < 10 ? "ARN" : null, heard));
        assertThat(status.airborne()).isEqualTo(expected != State.ON_GROUND && expected != State.LANDED);
        assertThat(states.onMap(a)).isEqualTo(onMap);
        double shownKm = onMap && estimateKm != null ? estimateKm : km;
        assertThat(states.positionOf(a).latitude()).isEqualTo(ARN_LAT - shownKm * KM);
    }
}
