package com.flighttracker.controller;

import com.flighttracker.config.AgentRequestGuard;
import com.flighttracker.dto.AirportFlights;
import com.flighttracker.model.Airport;
import com.flighttracker.repository.AirportRepository;
import com.flighttracker.service.ClientIpResolver;
import com.flighttracker.service.live.AirportFlightsRateLimiter;
import com.flighttracker.service.live.AirportFlightsService;
import org.junit.jupiter.api.Test;
import org.springframework.test.web.servlet.MockMvc;
import org.springframework.test.web.servlet.request.MockHttpServletRequestBuilder;
import org.springframework.test.web.servlet.setup.MockMvcBuilders;

import java.time.Duration;
import java.time.Instant;
import java.util.List;
import java.util.Optional;

import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.times;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.get;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.header;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.jsonPath;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.status;

/** /api/airports: an unknown code is a bodyless 404, an over-long one a 400 that is never looked up; /flights is limited per client. */
class AirportControllerTest {

    private final AirportRepository airports = mock(AirportRepository.class);
    private final AirportFlightsService flights = mock(AirportFlightsService.class);
    private final FlightDetailsControllerTest.MutableClock clock = new FlightDetailsControllerTest.MutableClock(Instant.parse("2026-12-29T08:00:00Z"));
    private final MockMvc mvc = MockMvcBuilders.standaloneSetup(new AirportController(airports, flights,
            new AirportFlightsRateLimiter(clock, new ClientIpResolver("127.0.0.1,::1"),
                    new AgentRequestGuard("https://flight.example", false)))).build();

    @Test
    void anUnknownCodeIsANotFound() throws Exception {
        when(airports.findByIataCode("XYZ")).thenReturn(Optional.empty());

        mvc.perform(get("/api/airports/info").param("code", "XYZ")).andExpect(status().isNotFound());
    }

    @Test
    void aCodeOverTheCapIsABadRequestAndNeverLookedUp() throws Exception {
        String tooLong = "A".repeat(AirportController.MAX_CODE_LENGTH + 1);

        mvc.perform(get("/api/airports/info").param("code", tooLong)).andExpect(status().isBadRequest());

        verify(airports, never()).findByIataCode(anyString());
    }

    @Test
    void search_answersTheOneAirport_orAnEmptyList() throws Exception {
        when(flights.search("Stockholm")).thenReturn(Optional.of(
                new Airport("ESSA", "ARN", "Stockholm-Arlanda Airport", "Stockholm", "SE", 59.65, 17.93)));

        mvc.perform(get("/api/airports/search").param("q", " Stockholm ")).andExpect(status().isOk())
                .andExpect(jsonPath("$.length()").value(1))
                .andExpect(jsonPath("$[0].iataCode").value("ARN"))
                .andExpect(jsonPath("$[0].latitude").value(59.65));
        mvc.perform(get("/api/airports/search").param("q", "nowhere")).andExpect(status().isOk())
                .andExpect(jsonPath("$").isEmpty());
    }

    @Test
    void search_blankOrOverLongTextIsNeverLookedUp() throws Exception {
        mvc.perform(get("/api/airports/search").param("q", " ")).andExpect(status().isOk()).andExpect(jsonPath("$").isEmpty());
        mvc.perform(get("/api/airports/search").param("q", "A".repeat(FlightController.MAX_SEARCH_LENGTH + 1)))
                .andExpect(status().isBadRequest());

        verify(flights, never()).search(anyString());
    }

    private static MockHttpServletRequestBuilder flightsOf(String code, String ip) {
        return get("/api/airports/flights").param("code", code).with(request -> {
            request.setRemoteAddr(ip);
            return request;
        });
    }

    @Test
    void flights_answersTheListsAndTheirCounts() throws Exception {
        AirportFlights.Flight flight = new AirportFlights.Flight("abc123", "SAS100", clock.instant(), 59.6, 17.9, null, true, true,
                "ESSA", "ARN", "Stockholm Arlanda", "EGLL", "LHR", "London Heathrow");
        when(flights.forAirport("ARN")).thenReturn(Optional.of(new AirportFlights(List.of(flight), 21, List.of(), 0)));

        mvc.perform(flightsOf("ARN", "203.0.113.5")).andExpect(status().isOk())
                .andExpect(jsonPath("$.departures[0].callsign").value("SAS100"))
                .andExpect(jsonPath("$.departures[0].observedAt").value("2026-12-29T08:00:00Z"))
                .andExpect(jsonPath("$.departures[0].atAirport").value(true))
                .andExpect(jsonPath("$.departures[0].destinationAirportIata").value("LHR"))
                .andExpect(jsonPath("$.departureCount").value(21))
                .andExpect(jsonPath("$.arrivals").isEmpty());
    }

    @Test
    void flights_unknownCodeIsA404_andAnOverLongOneA400ThatIsNeverLookedUp() throws Exception {
        when(flights.forAirport("XYZ")).thenReturn(Optional.empty());

        mvc.perform(flightsOf("XYZ", "203.0.113.5")).andExpect(status().isNotFound());
        mvc.perform(flightsOf("A".repeat(AirportController.MAX_CODE_LENGTH + 1), "203.0.113.5"))
                .andExpect(status().isBadRequest());

        verify(flights, times(1)).forAirport(anyString());
    }

    @Test
    void flights_overTheHourlyLimitIsA429WithoutALookup_forThatClientOnly() throws Exception {
        when(flights.forAirport("ARN")).thenReturn(Optional.of(new AirportFlights(List.of(), 0, List.of(), 0)));
        for (int i = 0; i < AirportFlightsRateLimiter.MAX_PER_HOUR; i++) {
            mvc.perform(flightsOf("ARN", "203.0.113.5")).andExpect(status().isOk());
        }

        mvc.perform(flightsOf("ARN", "203.0.113.5")).andExpect(status().isTooManyRequests())
                .andExpect(header().string("Retry-After", "3600"));
        verify(flights, times(AirportFlightsRateLimiter.MAX_PER_HOUR)).forAirport("ARN");

        mvc.perform(flightsOf("ARN", "198.51.100.7")).andExpect(status().isOk());
        clock.advance(Duration.ofHours(1).plusSeconds(1));
        mvc.perform(flightsOf("ARN", "203.0.113.5")).andExpect(status().isOk());
    }
}
