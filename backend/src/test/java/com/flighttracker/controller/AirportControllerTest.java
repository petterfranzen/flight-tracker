package com.flighttracker.controller;

import com.flighttracker.config.AgentRequestGuard;
import com.flighttracker.dto.AirportFlights;
import com.flighttracker.model.Airport;
import com.flighttracker.repository.AirportRepository;
import com.flighttracker.service.ClientIpResolver;
import com.flighttracker.service.live.AirportFlightsRateLimiter;
import com.flighttracker.service.live.AirportFlightsService;
import com.flighttracker.service.live.AirportSearchRateLimiter;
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

/** /api/airports: an unknown code is a bodyless 404, an over-long one a 400 that is never looked up; /flights and /search are limited per client. */
class AirportControllerTest {

    private static final ClientIpResolver IPS = new ClientIpResolver("127.0.0.1,::1");
    private static final AgentRequestGuard GUARD = new AgentRequestGuard("https://flight.example", false);

    private final AirportRepository airports = mock(AirportRepository.class);
    private final AirportFlightsService flights = mock(AirportFlightsService.class);
    private final FlightDetailsControllerTest.MutableClock clock = new FlightDetailsControllerTest.MutableClock(Instant.parse("2026-12-29T08:00:00Z"));
    private final MockMvc mvc = MockMvcBuilders.standaloneSetup(new AirportController(airports, flights,
            new AirportFlightsRateLimiter(clock, IPS, GUARD), new AirportSearchRateLimiter(clock, IPS, GUARD))).build();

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
    void search_tooShortOrTooLongTextIsNeverLookedUp() throws Exception {
        for (String text : List.of(" ", "a", " a ")) {
            mvc.perform(get("/api/airports/search").param("q", text)).andExpect(status().isOk()).andExpect(jsonPath("$").isEmpty());
        }
        mvc.perform(get("/api/airports/search").param("q", "A".repeat(FlightController.MAX_SEARCH_LENGTH + 1)))
                .andExpect(status().isBadRequest());

        verify(flights, never()).search(anyString());
    }

    @Test
    void search_overTheHourlyLimitIsA429WithoutALookup_forThatClientOnly() throws Exception {
        for (int i = 0; i < AirportSearchRateLimiter.MAX_PER_HOUR; i++) {
            mvc.perform(searchFor("arlanda", "203.0.113.5")).andExpect(status().isOk());
        }

        mvc.perform(searchFor("arlanda", "203.0.113.5")).andExpect(status().isTooManyRequests())
                .andExpect(header().string("Retry-After", "3600"));
        verify(flights, times(AirportSearchRateLimiter.MAX_PER_HOUR)).search("arlanda");
        mvc.perform(searchFor("a", "203.0.113.5")).andExpect(status().isOk());
        mvc.perform(searchFor("arlanda", "198.51.100.7")).andExpect(status().isOk());

        // The airport sheet has its own allowance.
        when(flights.forAirport("ARN")).thenReturn(Optional.of(new AirportFlights(List.of(), 0, List.of(), 0)));
        mvc.perform(flightsOf("ARN", "203.0.113.5")).andExpect(status().isOk());
    }

    private static MockHttpServletRequestBuilder searchFor(String text, String ip) {
        return from(ip, get("/api/airports/search").param("q", text));
    }

    private static MockHttpServletRequestBuilder flightsOf(String code, String ip) {
        return from(ip, get("/api/airports/flights").param("code", code));
    }

    private static MockHttpServletRequestBuilder from(String ip, MockHttpServletRequestBuilder builder) {
        return builder.with(request -> {
            request.setRemoteAddr(ip);
            return request;
        });
    }

    @Test
    void flights_answersTheListsAndTheirCounts() throws Exception {
        AirportFlights.Flight flight = new AirportFlights.Flight("abc123", "SAS100", clock.instant(), 59.6, 17.9, null, true, true, false, null, false, null,
                "ESSA", "ARN", "Stockholm Arlanda", "EGLL", "LHR", "London Heathrow");
        AirportFlights.Flight landing = new AirportFlights.Flight("abc124", "SAS200", clock.instant(), 59.0, 17.9, null, false, false, false, 7L, false, null,
                "EGLL", "LHR", "London Heathrow", "ESSA", "ARN", "Stockholm Arlanda");
        when(flights.forAirport("ARN")).thenReturn(Optional.of(new AirportFlights(List.of(flight), 21, List.of(landing), 1)));

        mvc.perform(flightsOf("ARN", "203.0.113.5")).andExpect(status().isOk())
                .andExpect(jsonPath("$.departures[0].callsign").value("SAS100"))
                .andExpect(jsonPath("$.departures[0].observedAt").value("2026-12-29T08:00:00Z"))
                .andExpect(jsonPath("$.departures[0].atAirport").value(true))
                .andExpect(jsonPath("$.departures[0].destinationAirportIata").value("LHR"))
                .andExpect(jsonPath("$.departureCount").value(21))
                .andExpect(jsonPath("$.departures[0].etaMinutes").isEmpty())
                .andExpect(jsonPath("$.arrivals[0].etaMinutes").value(7))
                .andExpect(jsonPath("$.arrivals[0].due").value(false))
                .andExpect(jsonPath("$.arrivals[0].landed").value(false));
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
