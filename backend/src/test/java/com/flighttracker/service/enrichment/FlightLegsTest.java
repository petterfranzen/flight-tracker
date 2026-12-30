package com.flighttracker.service.enrichment;

import com.flighttracker.model.Airport;
import com.flighttracker.repository.AirportRepository;
import com.flighttracker.service.live.LiveAircraft;
import com.flighttracker.service.live.LiveStateStore;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.CsvSource;

import java.time.Duration;
import java.time.Instant;
import java.util.List;
import java.util.Optional;

import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.when;

/** A leg that has fitted a flight holds for that flight until something contradicts it. */
class FlightLegsTest {

    private static final double NORTH = 0, EAST = 90, SOUTH = 180, WEST = 270;
    private static final double CRUISE = 10_000, LOW = 600;

    private final LiveStateStore live = mock(LiveStateStore.class);
    private final AirportRepository airports = mock(AirportRepository.class);
    private CallsignRouteService service;
    private Instant now = Instant.parse("2026-10-01T06:00:00Z");
    private String callsign = "OUT1";

    @BeforeEach
    void setUp() {
        when(live.get(anyString())).thenReturn(Optional.empty());
        when(airports.findAll()).thenReturn(List.of(
                airport("EFHK", 60.32, 24.96), airport("RJAA", 35.76, 140.39), airport("RJTT", 35.55, 139.78),
                airport("RKSI", 37.46, 126.44), airport("EKCH", 55.62, 12.66), airport("EGLL", 51.47, -0.45),
                airport("LFPG", 49.01, 2.55), airport("ESSA", 59.65, 17.92), airport("ENGM", 60.19, 11.10)));
        restart();
    }

    private static Airport airport(String icao, double lat, double lon) {
        return new Airport(icao, null, icao, null, null, lat, lon);
    }

    private void restart() {
        service = new CallsignRouteService(live, airports);
        service.loadAirports();
        service.use(RouteFiles.book("FIN73 EFHK-RJAA", "FIN41 EFHK-RKSI", "SAS983 EKCH-RJTT", "BAW5 EGLL-RJTT",
                "ANA212 EGLL-RJTT", "AFR276 LFPG-RJAA", "OUT1 ESSA-EGLL-ESSA", "STOP1 ESSA-EKCH-EGLL",
                "ONE1 ESSA-EGLL"));
    }

    /** The route given after one more report, {@code minutes} after the previous one. */
    private Optional<String> report(int minutes, double lat, double lon, Double altitudeM, Double heading, boolean onGround) {
        now = now.plus(Duration.ofMinutes(minutes));
        when(live.get("4ac9e5")).thenReturn(Optional.of(new LiveAircraft(1L, "4ac9e5", callsign, now, lat, lon,
                altitudeM, null, heading, null, onGround, "opensky", null, null, null, null, null)));
        return service.routeFor("4ac9e5", callsign).map(r -> r.originAirport() + "-" + r.destinationAirport());
    }

    private Optional<String> flying(int minutes, double lat, double lon, double heading) {
        return report(minutes, lat, lon, CRUISE, heading, false);
    }

    private Optional<String> parked(int minutes, double lat, double lon) {
        return report(minutes, lat, lon, null, null, true);
    }

    /** Europe to East Asia round Russia: over the Caucasus and Central Asia, over the pole, or over Alaska. */
    @ParameterizedTest
    @CsvSource({
            "FIN73,  EFHK-RJAA, 42.0,   47.0, 100", "FIN73,  EFHK-RJAA, 41.5,   60.0, 90",
            "FIN73,  EFHK-RJAA, 85.0,  -150.0, 200", "FIN73,  EFHK-RJAA, 64.0, -168.0, 220",
            "FIN41,  EFHK-RKSI, 42.0,   47.0, 100", "FIN41,  EFHK-RKSI, 41.5,   60.0, 90",
            "SAS983, EKCH-RJTT, 85.0,  -150.0, 200", "SAS983, EKCH-RJTT, 64.0, -168.0, 220",
            "BAW5,   EGLL-RJTT, 70.0, -150.0, 260", "BAW5,   EGLL-RJTT, 58.0,  -175.0, 240",
            "ANA212, EGLL-RJTT, 70.0, -150.0, 260", "AFR276, LFPG-RJAA, 70.0, -150.0, 260",
            "AFR276, LFPG-RJAA, 58.0,  -175.0, 240"})
    void aLongFlightRoundClosedAirspace_hasItsRouteEvenWhenFirstSeenHalfway(
            String flight, String route, double lat, double lon, double heading) {
        callsign = flight;
        assertThat(flying(0, lat, lon, heading)).contains(route);
    }

    @Test
    void aLongFlightKeepsItsRoute_whileItFirstHeadsAwayFromItsDestination() {
        callsign = "FIN73";
        assertThat(flying(0, 60.0, 25.0, SOUTH)).contains("EFHK-RJAA");
        assertThat(flying(60, 53.0, 25.0, SOUTH)).contains("EFHK-RJAA");
        assertThat(flying(60, 46.0, 28.0, 170)).contains("EFHK-RJAA");
        assertThat(flying(60, 42.0, 40.0, EAST)).contains("EFHK-RJAA");
    }

    @Test
    void anArrivalTurningDownwind_keepsTheOutboundLegUntilItHasLandedAndLeft() {
        assertThat(flying(0, 55.6, 9.0, 225)).contains("ESSA-EGLL");
        assertThat(report(60, 51.53, -0.40, LOW, 90.0, false)).as("downwind, 8 km short").contains("ESSA-EGLL");
        assertThat(report(3, 51.47, -0.30, 300.0, WEST, false)).contains("ESSA-EGLL");
        assertThat(parked(3, 51.47, -0.45)).as("the leg just flown").contains("ESSA-EGLL");
        assertThat(parked(50, 51.47, -0.45)).contains("ESSA-EGLL");
        assertThat(report(5, 51.47, -0.55, LOW, WEST, false)).as("off again").contains("EGLL-ESSA");
        assertThat(flying(40, 53.5, 4.0, 45)).contains("EGLL-ESSA");
    }

    @Test
    void aFlightWithAStop_showsTheLegJustFlownOnTheGround_thenTheNext() {
        callsign = "STOP1";
        assertThat(flying(0, 57.8, 15.0, 225)).contains("ESSA-EKCH");
        assertThat(parked(40, 55.62, 12.66)).contains("ESSA-EKCH");
        assertThat(report(45, 55.70, 12.70, LOW, NORTH, false)).contains("EKCH-EGLL");
        assertThat(flying(40, 53.3, 5.0, 240)).contains("EKCH-EGLL");
    }

    @Test
    void aLandingNobodySaw_isASilenceThatBeganLow() {
        flying(0, 55.6, 9.0, 225);
        report(60, 51.53, -0.40, LOW, 90.0, false);

        assertThat(report(45, 51.60, -0.50, LOW, WEST, false)).contains("EGLL-ESSA");
    }

    @Test
    void aSilenceAtCruise_isTheSameFlight() {
        flying(0, 55.6, 9.0, 225);

        assertThat(flying(45, 52.5, 1.5, 45)).as("one odd heading after a gap").contains("ESSA-EGLL");
    }

    @Test
    void aSilenceLongEnoughToHaveLandedAndLeft_isJudgedAfresh() {
        flying(0, 55.6, 9.0, 225);

        assertThat(flying(180, 55.6, 9.0, 45)).contains("EGLL-ESSA");
    }

    @Test
    void aRejectedTakeOffOrAReturnToTheStart_isStillTheFirstLeg() {
        assertThat(report(0, 59.70, 17.92, LOW, SOUTH, false)).contains("ESSA-EGLL");
        assertThat(parked(15, 59.65, 17.92)).contains("ESSA-EGLL");
        assertThat(report(60, 59.60, 17.90, LOW, SOUTH, false)).contains("ESSA-EGLL");
    }

    @Test
    void landingSomewhereElse_endsTheRoute() {
        callsign = "ONE1";
        assertThat(flying(0, 55.6, 9.0, 225)).contains("ESSA-EGLL");

        assertThat(parked(60, 53.63, 9.99)).as("on the ground in Hamburg, under the direct line").isEmpty();
    }

    @Test
    void anotherCallsign_startsAfresh() {
        flying(0, 55.6, 9.0, 225);
        callsign = "FIN73";

        assertThat(flying(5, 28.0, -60.0, WEST)).isEmpty();
    }

    @Test
    void flyingSomewhereElseForLong_endsTheRoute_aShortDeviationDoesNot() {
        callsign = "ONE1";
        assertThat(flying(0, 55.6, 9.0, SOUTH)).contains("ESSA-EGLL");
        assertThat(flying(20, 46.0, 14.0, SOUTH)).as("outside the route").contains("ESSA-EGLL");
        assertThat(flying(20, 54.5, 8.0, 240)).as("back on it").contains("ESSA-EGLL");
        assertThat(flying(20, 46.0, 14.0, SOUTH)).contains("ESSA-EGLL");
        assertThat(flying(29, 43.0, 15.0, SOUTH)).contains("ESSA-EGLL");
        assertThat(flying(1, 42.9, 15.0, SOUTH)).as("30 minutes outside").isEmpty();
    }

    @Test
    void onTheWayBackForLong_becomesTheReturnLeg() {
        assertThat(flying(0, 55.6, 9.0, 225)).contains("ESSA-EGLL");
        assertThat(flying(5, 55.6, 9.0, 45)).contains("ESSA-EGLL");
        assertThat(flying(30, 57.5, 13.0, 45)).contains("EGLL-ESSA");
    }

    @Test
    void afterARestart_climbingOrDescendingTellsTheLegBesideAStop() {
        assertThat(besideTheStop(-4.0)).contains("ESSA-EGLL");
        assertThat(besideTheStop(6.0)).contains("EGLL-ESSA");
    }

    /** First seen 8 km from the stop, heading back the way it came. */
    private Optional<String> besideTheStop(double verticalRateMs) {
        restart();
        when(live.get("4ac9e5")).thenReturn(Optional.of(new LiveAircraft(1L, "4ac9e5", callsign, now, 51.53, -0.40,
                LOW, null, 45.0, verticalRateMs, false, "opensky", null, null, null, null, null)));
        return service.routeFor("4ac9e5", callsign).map(r -> r.originAirport() + "-" + r.destinationAirport());
    }

    @Test
    void askingAboutAnEarlierCallsign_doesNotDisturbTheFlight() {
        flying(0, 55.6, 9.0, 225);
        service.routeFor("4ac9e5", "ONE1");

        assertThat(report(60, 51.53, -0.40, LOW, 90.0, false)).contains("ESSA-EGLL");
    }

    @Test
    void anAircraftNoLongerLive_isForgotten() {
        flying(0, 55.6, 9.0, 225);
        when(live.get("4ac9e5")).thenReturn(Optional.empty());
        service.forgetGoneAircraft();

        assertThat(flying(5, 55.6, 9.0, 45)).as("judged afresh").contains("EGLL-ESSA");
    }

    @Test
    void aNewRoutesFile_changesTheRouteOnlyWhenItsAirportsDiffer() {
        flying(0, 55.6, 9.0, 225);
        report(60, 51.53, -0.40, LOW, 90.0, false);
        service.use(RouteFiles.book("OUT1 ESSA-EGLL-ESSA", "NEW1 ESSA-ENGM"));
        assertThat(report(1, 51.53, -0.38, LOW, 90.0, false)).contains("ESSA-EGLL");

        service.use(RouteFiles.book("OUT1 ESSA-EKCH"));
        assertThat(report(1, 51.53, -0.36, LOW, 90.0, false)).isEmpty();
    }
}
