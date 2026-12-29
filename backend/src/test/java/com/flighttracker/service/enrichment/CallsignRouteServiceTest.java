package com.flighttracker.service.enrichment;

import com.flighttracker.model.Airport;
import com.flighttracker.repository.AirportRepository;
import com.flighttracker.service.live.LiveAircraft;
import com.flighttracker.service.live.LiveStateStore;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;

import java.time.Instant;
import java.util.List;
import java.util.Optional;

import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.when;

/** A route is given only when the aircraft is somewhere that route could take it. */
class CallsignRouteServiceTest {

    private static final double NORTH = 0, EAST = 90, SOUTH_WEST = 225, NORTH_EAST = 45;

    private final LiveStateStore live = mock(LiveStateStore.class);
    private final AirportRepository airports = mock(AirportRepository.class);
    private final CallsignRouteService service = new CallsignRouteService(live, airports);

    @BeforeEach
    void setUp() {
        when(airports.findAll()).thenReturn(List.of(
                airport("ESSA", "Stockholm Arlanda", 59.65, 17.92),
                airport("EGLL", "London Heathrow", 51.47, -0.45),
                airport("EKCH", "Copenhagen", 55.62, 12.66),
                airport("KJFK", "New York JFK", 40.64, -73.78),
                airport("NOWHERE", "No coordinates", null, null)));
        service.loadAirports();
        service.use(RouteFiles.book("SAS1 ESSA-EGLL", "SAS2 ESSA-EKCH-EGLL", "SAS3 ESSA-EGLL-ESSA",
                "SAS4 ESSA-XXXX", "SAS5 ESSA-XXXX-EGLL", "SAS6 ESSA-NOWHERE", "SAS7 ESSA-ESSA"));
    }

    private static Airport airport(String icao, String name, Double lat, Double lon) {
        return new Airport(icao, null, name, null, null, lat, lon);
    }

    private void at(double lat, double lon, Double heading, boolean onGround) {
        when(live.get("4ac9e5")).thenReturn(Optional.of(new LiveAircraft(1L, "4ac9e5", "SAS1", Instant.EPOCH, lat, lon,
                null, null, heading, null, onGround, "opensky", null, null, null, null, null)));
    }

    private Optional<String> route(String callsign) {
        return service.routeFor("4ac9e5", callsign).map(r -> r.originAirport() + "-" + r.destinationAirport());
    }

    @Test
    void anAircraftBetweenTheTwoAirports_getsTheRouteWithNamesAndCoordinates() {
        at(55.6, 9.0, SOUTH_WEST, false);

        assertThat(service.routeFor("4ac9e5", " sas1 ")).contains(new Route(
                "ESSA", "Stockholm Arlanda", 59.65, 17.92, "EGLL", "London Heathrow", 51.47, -0.45));
    }

    @Test
    void anAircraftNowhereNearTheRoute_getsNone() {
        at(28.6, 77.1, EAST, false);
        assertThat(route("SAS1")).isEmpty();

        at(40.64, -73.78, null, true);
        assertThat(route("SAS1")).isEmpty();
    }

    @Test
    void atEitherEnd_aDirectRouteFitsWithoutAHeading() {
        at(59.65, 17.92, null, true);
        assertThat(route("SAS1")).contains("ESSA-EGLL");

        at(51.47, -0.45, null, true);
        assertThat(route("SAS1")).contains("ESSA-EGLL");
    }

    @Test
    void withAStop_theLegTheAircraftIsOnIsGiven() {
        at(57.8, 15.0, SOUTH_WEST, false);
        assertThat(route("SAS2")).contains("ESSA-EKCH");

        at(53.3, 5.0, SOUTH_WEST, false);
        assertThat(route("SAS2")).contains("EKCH-EGLL");
    }

    @Test
    void outAndBackUnderOneCallsign_isToldApartByHeading() {
        at(55.6, 9.0, SOUTH_WEST, false);
        assertThat(route("SAS3")).contains("ESSA-EGLL");

        at(55.6, 9.0, NORTH_EAST, false);
        assertThat(route("SAS3")).contains("EGLL-ESSA");
    }

    @Test
    void severalLegsAndNothingToTellThemApart_isNoRoute() {
        at(55.6, 9.0, null, false);
        assertThat(route("SAS3")).isEmpty();

        at(51.47, -0.45, NORTH, true);
        assertThat(route("SAS3")).isEmpty();
    }

    @Test
    void anUnknownAirport_neverFits() {
        at(59.0, 16.0, SOUTH_WEST, false);

        assertThat(route("SAS4")).isEmpty();
        assertThat(route("SAS5")).as("the stop between is unknown, so neither leg can be checked").isEmpty();
        assertThat(route("SAS6")).isEmpty();
        assertThat(route("SAS7")).isEmpty();
    }

    @Test
    void noCallsignNoAircraftOrNotLive_isNoRoute() {
        assertThat(route("SAS1")).as("not live").isEmpty();
        at(55.6, 9.0, SOUTH_WEST, false);
        assertThat(route(null)).isEmpty();
        assertThat(route("  ")).isEmpty();
        assertThat(route("SAS999")).isEmpty();
        assertThat(service.routeFor(null, "SAS1")).isEmpty();
    }

    @Test
    void beforeAnyFileOrAirports_isNoRoute() {
        CallsignRouteService fresh = new CallsignRouteService(live, airports);
        at(55.6, 9.0, SOUTH_WEST, false);
        assertThat(fresh.routeFor("4ac9e5", "SAS1")).isEmpty();

        fresh.use(RouteFiles.book("SAS1 ESSA-EGLL"));
        assertThat(fresh.routeFor("4ac9e5", "SAS1")).as("airports not loaded").isEmpty();

        fresh.loadAirports();
        assertThat(fresh.routeFor("4ac9e5", "SAS1")).isPresent();
    }
}
