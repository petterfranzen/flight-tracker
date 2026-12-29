package com.flighttracker.service.live;

import com.flighttracker.dto.AirportFlights;
import com.flighttracker.dto.AirportFlights.Flight;
import com.flighttracker.model.Airport;
import com.flighttracker.repository.AirportRepository;
import com.flighttracker.service.coverage.GapEstimate;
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
    private final AirportFlightsService service = new AirportFlightsService(live, enrichment, airports, clock);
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
        String icao24 = "id" + callsign;
        LiveAircraft a = new LiveAircraft(1L, icao24, callsign, NOW, latitude, ARN_LON,
                null, velocityMs, null, null, onGround, "opensky", null, null, null, null, gap);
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
    void arrivals_aSilentAircraftWhoseEstimateHasReachedTheAirportHasNoEta() {
        inbound("LOST1", ARN_LAT, 80.0, silent(TrackState.COVERAGE_LOST));
        inbound("LOST2", 58.65, 200.0, silent(TrackState.COVERAGE_LOST));
        inbound("LANDING1", ARN_LAT, 80.0, null);

        assertThat(arlanda().arrivals()).extracting(Flight::callsign, Flight::etaMinutes)
                .containsExactly(tuple("LANDING1", 0L), tuple("LOST2", 9L), tuple("LOST1", null));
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
    void readsOnlyAircraftHeardFromLately_andNeverCallsOutForARoute() {
        flies("OUT1", "ESSA", "EGLL", 59, false);

        arlanda();

        Instant twoHoursAgo = NOW.minus(Duration.ofHours(2));
        verify(live).liveAircraft(twoHoursAgo, twoHoursAgo);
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
