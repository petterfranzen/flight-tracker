package com.flighttracker.service.live;

import com.flighttracker.dto.AirportFlights;
import com.flighttracker.dto.AirportFlights.Flight;
import com.flighttracker.dto.FlightStatus.State;
import com.flighttracker.model.Airport;
import com.flighttracker.repository.AirportRepository;
import com.flighttracker.service.coverage.GapEstimate;
import com.flighttracker.service.coverage.LastSeenAirport;
import com.flighttracker.service.coverage.TrackState;
import com.flighttracker.service.enrichment.AircraftEnrichmentService;
import com.flighttracker.service.enrichment.Route;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;

import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.util.ArrayList;
import java.util.List;
import java.util.Optional;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.tuple;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.Mockito.clearInvocations;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.times;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.verifyNoInteractions;
import static org.mockito.Mockito.when;

/** Which live aircraft count as an airport's departures and arrivals, in what order, and how often they are worked out. */
class AirportFlightsServiceTest {

    private static final double ARN_LAT = 59.65;
    private static final double ARN_LON = 17.92;

    private final LiveStateStore live = mock(LiveStateStore.class);
    private final AircraftEnrichmentService enrichment = mock(AircraftEnrichmentService.class);
    private final AirportRepository airports = mock(AirportRepository.class);
    private static final Instant NOW = Instant.parse("2026-12-29T08:00:00Z");

    private final Clock clock = mock(Clock.class);
    private final AirportFlightsService service = new AirportFlightsService(live, enrichment, airports,
            new FlightStates(live, enrichment, mock(LastSeenAirport.class), clock), clock);
    private final List<LiveAircraft> aircraft = new ArrayList<>();

    @BeforeEach
    void setUp() {
        when(clock.instant()).thenReturn(NOW);
        Airport arlanda = new Airport("ESSA", "ARN", "Stockholm Arlanda", null, "SE", ARN_LAT, ARN_LON);
        when(airports.findByIataCode("ARN")).thenReturn(Optional.of(arlanda));
        when(airports.findById("ESSA")).thenReturn(Optional.of(arlanda));
        when(airports.findById("EGLL")).thenReturn(Optional.of(
                new Airport("EGLL", "LHR", "London Heathrow", null, "GB", 51.47, -0.45)));
        when(live.liveAircraft(any(), any())).thenReturn(aircraft);
    }

    private LiveAircraft flies(String callsign, String from, String to, double latitude, boolean onGround) {
        return flies(callsign, from, to, latitude, onGround, null, null);
    }

    /** Heading for Arlanda at this speed; with a gap, silent, its position an estimate. */
    private LiveAircraft inbound(String callsign, double latitude, Double velocityMs, GapEstimate gap) {
        return flies(callsign, "EGLL", "ESSA", latitude, false, velocityMs, gap);
    }

    private LiveAircraft flies(String callsign, String from, String to, double latitude, boolean onGround,
                               Double velocityMs, GapEstimate gap) {
        return add(from, to, new LiveAircraft(1L, "id" + callsign, callsign, NOW, latitude, ARN_LON,
                null, velocityMs, null, null, onGround, "opensky", null, null, null, null, gap));
    }

    /** Bound for Arlanda at 200 m/s, last heard from this long ago there; estimated to be somewhere else, or not at all (null). */
    private LiveAircraft lastHeard(String callsign, int minutesAgo, double latitude, Double estimatedLatitude, GapEstimate gap) {
        return add("EGLL", "ESSA", new LiveAircraft(1L, "id" + callsign, callsign, NOW.minus(Duration.ofMinutes(minutesAgo)),
                latitude, ARN_LON, null, 200.0, null, null, false, "opensky", null,
                estimatedLatitude, estimatedLatitude == null ? null : ARN_LON, estimatedLatitude == null ? null : NOW, gap));
    }

    private LiveAircraft add(String from, String to, LiveAircraft a) {
        String icao24 = a.icao24();
        String callsign = a.callsign();
        aircraft.add(a);
        boolean toArlanda = "ESSA".equals(to);
        when(enrichment.knownRoute(icao24, callsign)).thenReturn(Optional.of(new Route(from, null, null, null,
                to, null, toArlanda ? ARN_LAT : null, toArlanda ? ARN_LON : null)));
        return a;
    }

    private static GapEstimate silent(TrackState state) {
        return new GapEstimate(state, 0.5, 0.5, 0, 0, 1000, NOW, null, null, null, null, "test");
    }

    private AirportFlights arlanda() {
        return service.forAirport("ARN").orElseThrow();
    }

    @Test
    void splitsByDirection_nearestFirst_withTheOtherEndNamed() {
        flies("FAR1", "ESSA", "EGLL", 55, false);
        flies("NEAR1", "ESSA", "EGLL", 59, false);
        flies("IN1", "EGLL", "ESSA", 57, false);
        flies("OTHER1", "EGLL", "ESMQ", 59.6, false);

        AirportFlights flights = arlanda();

        assertThat(flights.departures()).extracting(Flight::callsign).containsExactly("NEAR1", "FAR1");
        assertThat(flights.arrivals()).extracting(Flight::callsign).containsExactly("IN1");
        assertThat(flights.departures().getFirst().destinationAirportIata()).isEqualTo("LHR");
        assertThat(flights.departures().getFirst().destinationAirportName()).isEqualTo("London Heathrow");
    }

    @Test
    void onTheGround_aDepartureThatHasLandedElsewhereIsLeftOut_andTheRestSayWhereTheyStand() {
        flies("GATE1", "ESSA", "EGLL", ARN_LAT, true);
        flies("GONE1", "ESSA", "EGLL", 51.47, true);
        flies("HERE1", "EGLL", "ESSA", ARN_LAT, true);
        flies("THERE1", "EGLL", "ESSA", 51.47, true);

        AirportFlights flights = arlanda();

        assertThat(flights.departures()).extracting(Flight::callsign).containsExactly("GATE1");
        assertThat(flights.arrivals()).extracting(Flight::callsign, Flight::atAirport)
                .containsExactly(tuple("HERE1", true),
                        tuple("THERE1", false));
    }

    @Test
    void arrivals_theSoonestToLandFirst_thenThoseWithoutAnEta_thenWhatIsOnTheGround() {
        flies("HERE1", "EGLL", "ESSA", ARN_LAT, true);
        inbound("NOSPEED1", 59, null, null);
        inbound("SLOW1", 58.65, 50.0, null);
        inbound("FAST1", 57.65, 250.0, null);
        when(live.stateOf(inbound("DOWN1", 59.6, 80.0, silent(TrackState.LANDED_INFERRED))))
                .thenReturn(TrackState.LANDED_INFERRED);

        // FAST1 is twice as far away as SLOW1 and lands first: 222 km at 250 m/s, 111 km at 50 m/s.
        assertThat(arlanda().arrivals()).extracting(Flight::callsign, Flight::etaMinutes, Flight::landed)
                .containsExactly(tuple("FAST1", 15L, false), tuple("SLOW1", 37L, false),
                        tuple("NOSPEED1", null, false), tuple("HERE1", null, false), tuple("DOWN1", null, true));
    }

    @Test
    void arrivals_silentAndByTheEstimateAtTheAirport_isDue_firstOfAll() {
        inbound("LOST1", ARN_LAT, 80.0, silent(TrackState.COVERAGE_LOST));
        inbound("LOST2", 58.65, 200.0, silent(TrackState.COVERAGE_LOST));
        inbound("LANDING1", ARN_LAT, 80.0, null);

        assertThat(arlanda().arrivals()).extracting(Flight::callsign, Flight::etaMinutes, Flight::due)
                .containsExactly(tuple("LOST1", null, true), tuple("LANDING1", 0L, false), tuple("LOST2", 9L, false));
    }

    @Test
    void arrivals_dueButQuietForMoreThanTenMinutes_goesBelowTheFlightsWithAnEta() {
        inbound("UNKNOWN1", 59, null, null);
        inbound("FAR1", 50, 200.0, null);
        lastHeard("LONG1", 25, 59, ARN_LAT, silent(TrackState.COVERAGE_LOST));
        lastHeard("LONG2", 11, 59, ARN_LAT, silent(TrackState.COVERAGE_LOST));
        lastHeard("JUST1", 10, 59, ARN_LAT, silent(TrackState.COVERAGE_LOST));
        lastHeard("JUST2", 4, 59, ARN_LAT, silent(TrackState.COVERAGE_LOST));

        assertThat(arlanda().arrivals()).extracting(Flight::callsign, Flight::due)
                .containsExactly(tuple("JUST2", true), tuple("JUST1", true), tuple("FAR1", false),
                        tuple("LONG2", true), tuple("LONG1", true), tuple("UNKNOWN1", false));
    }

    @Test
    void arrivals_quietOnTheWay_keepsItsPlaceByTheEstimate_andSaysWhenItWasLastHeardFrom() {
        inbound("SOONER1", 59.2, 200.0, null);
        inbound("LATER1", 57, 200.0, null);
        lastHeard("QUIET1", 30, 55, 58.65, silent(TrackState.COVERAGE_LOST));

        assertThat(arlanda().arrivals()).extracting(Flight::callsign, Flight::etaMinutes, Flight::due, Flight::observedAt)
                .containsExactly(tuple("SOONER1", 4L, false, NOW), tuple("QUIET1", 9L, false, NOW.minus(Duration.ofMinutes(30))),
                        tuple("LATER1", 25L, false, NOW));
    }

    @Test
    void arrivals_quietSinceBeforeARestart_isJudgedByItsAge_withoutAGapOrAnEstimate() {
        // 9 minutes away when last heard from, 30 minutes ago; and 37 minutes away then.
        lastHeard("OVER1", 30, 58.65, null, null);
        lastHeard("COMING1", 30, 55.65, null, null);
        // Dead reckoning has reached the airport, no poll has looked for it yet.
        lastHeard("OVER2", 40, 58.65, ARN_LAT, null);
        // Last headed elsewhere, so the estimate ends beside the airport: 9 minutes "away" for ever.
        lastHeard("OVER3", 50, 58.65, 58.65, null);

        assertThat(arlanda().arrivals()).extracting(Flight::callsign, Flight::etaMinutes, Flight::due)
                .containsExactly(tuple("COMING1", 7L, false), tuple("OVER1", null, true), tuple("OVER2", null, true),
                        tuple("OVER3", null, true));
    }

    @Test
    void arrivals_theLimitCutsTheFarEnd_notOneThatShouldBeLanding() {
        for (int i = 0; i < AirportFlightsService.LIST_LIMIT + 5; i++) inbound("IN" + i, 58 - i * 0.2, 200.0, null);
        lastHeard("LONG1", 25, 59, ARN_LAT, silent(TrackState.COVERAGE_LOST));
        lastHeard("JUST1", 4, 59, ARN_LAT, silent(TrackState.COVERAGE_LOST));
        // Silent for longer than the app takes a flight to be over: it has no such claim.
        lastHeard("OVER1", 45, 59, ARN_LAT, silent(TrackState.COVERAGE_LOST));

        AirportFlights flights = arlanda();

        assertThat(flights.arrivals()).hasSize(AirportFlightsService.LIST_LIMIT);
        assertThat(flights.arrivals()).extracting(Flight::callsign).startsWith("JUST1", "IN0").endsWith("IN17", "LONG1");
        assertThat(flights.arrivalCount()).isEqualTo(AirportFlightsService.LIST_LIMIT + 8);
    }

    @Test
    void arrivals_onlyTheFiveLastHeardFromOfThoseDue_leaveRoomForTheRest_andAllAreCounted() {
        for (int i = 0; i < AirportFlightsService.LIST_LIMIT + 5; i++) {
            lastHeard("DUE" + i, 1 + i, 59, ARN_LAT, silent(TrackState.COVERAGE_LOST));
        }
        for (int i = 0; i < 3; i++) inbound("IN" + i, 58 - i * 0.2, 200.0, null);

        AirportFlights flights = arlanda();

        assertThat(flights.arrivals()).extracting(Flight::callsign)
                .containsExactly("DUE0", "DUE1", "DUE2", "DUE3", "DUE4", "IN0", "IN1", "IN2");
        assertThat(flights.arrivalCount()).isEqualTo(AirportFlightsService.LIST_LIMIT + 8);
    }

    @Test
    void arrivals_theFiveDueIncludeThoseQuietForLonger_belowTheFlightsWithAnEta() {
        for (int i = 0; i < 4; i++) lastHeard("LONG" + i, 12 + i, 59, ARN_LAT, silent(TrackState.COVERAGE_LOST));
        for (int i = 0; i < 3; i++) lastHeard("JUST" + i, 4 + i, 59, ARN_LAT, silent(TrackState.COVERAGE_LOST));
        inbound("IN1", 58, 200.0, null);

        assertThat(arlanda().arrivals()).extracting(Flight::callsign)
                .containsExactly("JUST0", "JUST1", "JUST2", "IN1", "LONG0", "LONG1");
    }

    @Test
    void arrivals_aFullListKeepsTheSoonest_notTheOnesAlreadyParked() {
        for (int i = 0; i < AirportFlightsService.LIST_LIMIT; i++) flies("PARKED" + i, "EGLL", "ESSA", ARN_LAT, true);
        inbound("IN1", 55, 200.0, null);

        AirportFlights flights = arlanda();

        assertThat(flights.arrivals().getFirst().callsign()).isEqualTo("IN1");
        assertThat(flights.arrivalCount()).isEqualTo(AirportFlightsService.LIST_LIMIT + 1);
    }

    @Test
    void departures_inTheAirFirst_withoutAnEta_andOneThatHasLandedElsewhereIsLeftOut() {
        flies("GATE1", "ESSA", "EGLL", ARN_LAT, true);
        flies("OUT1", "ESSA", "EGLL", 58, false, 200.0, null);
        when(live.stateOf(flies("LANDED1", "ESSA", "EGLL", 51.5, false, 80.0, silent(TrackState.LANDED_CONFIRMED))))
                .thenReturn(TrackState.LANDED_CONFIRMED);

        AirportFlights flights = arlanda();

        assertThat(flights.departures()).extracting(Flight::callsign, Flight::etaMinutes)
                .containsExactly(tuple("OUT1", null), tuple("GATE1", null));
        assertThat(flights.departureCount()).isEqualTo(2);
    }

    @Test
    void aFlightBackToWhereItStartedIsNotListed() {
        flies("LOCAL1", "ESSA", "ESSA", 59, false);

        AirportFlights flights = arlanda();

        assertThat(flights.departures()).isEmpty();
        assertThat(flights.departureCount()).isZero();
        assertThat(flights.arrivals()).isEmpty();
        assertThat(flights.arrivalCount()).isZero();
    }

    @Test
    void capsEachList_butCountsThemAll() {
        for (int i = 0; i < AirportFlightsService.LIST_LIMIT + 3; i++) flies("OUT" + i, "ESSA", "EGLL", 59 - i * 0.1, false);

        AirportFlights flights = arlanda();

        assertThat(flights.departures()).hasSize(AirportFlightsService.LIST_LIMIT);
        assertThat(flights.departureCount()).isEqualTo(AirportFlightsService.LIST_LIMIT + 3);
    }

    @Test
    void silentForHours_onlyAnArrivalStillOnItsWayIsListed() {
        lastHeard("OCEAN1", 180, 20, null, null);
        lastHeard("OVERDUE1", 180, 57, null, null);
        lastHeard("TODAY1", 5, 58, null, null);
        add("ESSA", "EGLL", new LiveAircraft(1L, "idGONE1", "GONE1", NOW.minus(Duration.ofHours(3)), 58, ARN_LON,
                null, 200.0, null, null, false, "opensky", null, null, null, null, null));

        AirportFlights flights = arlanda();

        assertThat(flights.arrivals()).extracting(Flight::callsign, f -> f.flightStatus().state())
                .containsExactly(tuple("TODAY1", State.IN_AIR), tuple("OCEAN1", State.QUIET));
        assertThat(flights.departures()).isEmpty();
    }

    @Test
    void readsOnlyAircraftHeardFromLately_andNeverCallsOutForARoute() {
        flies("OUT1", "ESSA", "EGLL", 59, false);

        arlanda();

        verify(live).liveAircraft(NOW.minus(Duration.ofHours(12)), NOW.minus(Duration.ofHours(2)));
        verify(enrichment, never()).routeFor(any(), any(), any());
    }

    @Test
    void anAirportsAnswerIsReusedUntilItExpires_byEitherCode() {
        arlanda();
        service.forAirport("arn");
        service.forAirport("ESSA");
        verify(live, times(1)).liveAircraft(any(), any());

        // Asked again by the same codes, the airport isn't looked up either.
        clearInvocations(airports);
        arlanda();
        service.forAirport("ESSA");
        verifyNoInteractions(airports);

        when(clock.instant()).thenReturn(NOW.plus(AirportFlightsService.CACHE_TTL));
        arlanda();
        verify(live, times(2)).liveAircraft(any(), any());
    }

    @Test
    void search_anExactCodeIsThatAirport_withoutReadingTheLiveSet() {
        when(airports.icaoCodeForExactIataOrIcao("arn")).thenReturn(Optional.of("ESSA"));

        assertThat(service.search("arn")).map(Airport::iataCode).contains("ARN");
        verifyNoInteractions(live);
    }

    @Test
    void search_aCityIsItsAirportWithTheMostTrackedFlights() {
        when(airports.findMatching("Birmingham")).thenReturn(List.of(
                new Airport("KBHM", "BHM", "Birmingham-Shuttlesworth", "Birmingham", "US", 33.56, -86.75),
                new Airport("EGBB", "BHX", "Birmingham Airport", "Birmingham", "GB", 52.45, -1.75)));
        flies("OUT1", "EGBB", "EGLL", 59, false);
        flies("IN1", "EGLL", "EGBB", 57, false);
        flies("SMALL1", "KBHM", "EGLL", 59, false);

        assertThat(service.search("Birmingham")).map(Airport::iataCode).contains("BHX");

        // The answer follows the traffic, so it cannot come from the order of the names.
        flies("OUT2", "KBHM", "EGLL", 59, false);
        flies("IN2", "EGLL", "KBHM", 57, false);
        assertThat(service.search("Birmingham")).map(Airport::iataCode).contains("BHM");
    }

    @Test
    void search_aWellKnownCityIsItsMainAirport_whateverFliesToASmallerPlaceOfThatName() {
        when(airports.findById("SPJC")).thenReturn(Optional.of(
                new Airport("SPJC", "LIM", "Jorge Chávez", "Lima", "PE", -12.02, -77.11)));

        assertThat(service.search("lima")).map(Airport::iataCode).contains("LIM");
        verifyNoInteractions(live);
    }

    @Test
    void search_aWordStartingWithTheTextBeatsABusierAirportThatOnlyContainsIt() {
        when(airports.findMatching("nice")).thenReturn(List.of(
                new Airport("LIPZ", "VCE", "Venice Marco Polo", "Venezia", "IT", 45.5, 12.35),
                new Airport("LFMN", "NCE", "Nice-Côte d'Azur", null, "FR", 43.66, 7.21)));
        flies("BUSY1", "LIPZ", "EGLL", 50, false);

        assertThat(service.search("nice")).map(Airport::iataCode).contains("NCE");
    }

    @Test
    void search_anotherNameOfACityStartsAWordToo() {
        when(airports.findMatching("munchen")).thenReturn(List.of(
                new Airport("AAAA", "AAA", "Oldmunchen", null, "XX", 1.0, 1.0),
                new Airport("EDDM", "MUC", "Munich Airport", "Munich", "DE", 48.35, 11.79)));
        flies("BUSY1", "AAAA", "EGLL", 50, false);

        assertThat(service.search("munchen")).map(Airport::iataCode).contains("MUC");
    }

    @Test
    void search_goesOnPastAnExactCodeTheSheetCannotOpen() {
        Airport airfield = new Airport("LIMA", null, "Torino-Aeritalia", "Torino", "IT", 45.08, 7.6);
        when(airports.icaoCodeForExactIataOrIcao("Lima")).thenReturn(Optional.of("LIMA"));
        when(airports.findById("LIMA")).thenReturn(Optional.of(airfield));
        when(airports.findMatching("Lima")).thenReturn(List.of(airfield,
                new Airport("SPJC", "LIM", "Jorge Chávez", "Lima", "PE", -12.02, -77.11)));

        assertThat(service.search("Lima")).map(Airport::iataCode).contains("LIM");
    }

    @Test
    void search_anAirportWithoutACityIsNotOneCalledNull() {
        when(airports.findMatching("nu")).thenReturn(List.of(
                new Airport("AAAA", "AAA", "Kinuma", null, "XX", 1.0, 1.0),
                new Airport("BBBB", "BBB", "Nuuk", null, "GL", 64.19, -51.68)));

        assertThat(service.search("nu")).map(Airport::iataCode).contains("BBB");
    }

    @Test
    void search_leavesOutAnAirportTheSheetCannotOpen() {
        when(airports.findMatching("strip")).thenReturn(List.of(
                new Airport("ESXX", null, "Strip One", null, "SE", 60.0, 15.0),
                new Airport("ESYY", "YYY", "Strip Two", null, "SE", null, null)));

        assertThat(service.search("strip")).isEmpty();
    }

    @Test
    void anUnknownAirportIsEmpty_withoutReadingTheLiveSet() {
        assertThat(service.forAirport("XYZ")).isEmpty();
        verifyNoInteractions(live);
    }
}
