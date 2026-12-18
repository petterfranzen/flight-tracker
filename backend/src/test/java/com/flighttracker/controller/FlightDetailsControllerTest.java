package com.flighttracker.controller;

import com.flighttracker.config.AgentRequestGuard;
import com.flighttracker.service.ClientIpResolver;
import com.flighttracker.service.live.LiveStateStore;
import com.flighttracker.service.schedule.DetailsRateLimiter;
import com.flighttracker.service.schedule.FlightDetails;
import com.flighttracker.service.schedule.FlightDetailsService;
import com.flighttracker.service.schedule.FlightEnd;
import com.flighttracker.service.schedule.FlightScheduleService;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.test.web.servlet.MockMvc;
import org.springframework.test.web.servlet.request.RequestPostProcessor;
import org.springframework.test.web.servlet.setup.MockMvcBuilders;

import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.time.LocalDate;
import java.time.ZoneId;
import java.time.ZoneOffset;
import java.util.Optional;

import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.times;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.verifyNoInteractions;
import static org.mockito.Mockito.when;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.get;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.content;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.header;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.jsonPath;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.status;

/** {@code GET /api/schedule/details}: the 200, the 204 and the 400. */
class FlightDetailsControllerTest {

    private static final LocalDate TODAY = LocalDate.parse("2026-12-06");

    private final FlightScheduleService schedule = mock(FlightScheduleService.class);
    private final FlightDetailsService details = mock(FlightDetailsService.class);
    private final MutableClock clock = new MutableClock(Instant.parse("2026-12-06T08:00:00Z"));
    private MockMvc mvc;

    @BeforeEach
    void setUp() {
        when(schedule.today()).thenReturn(TODAY);
        DetailsRateLimiter limiter = new DetailsRateLimiter(clock, new ClientIpResolver("127.0.0.1,::1"),
                new AgentRequestGuard("https://flight.example", false));
        mvc = MockMvcBuilders.standaloneSetup(
                new ScheduleController(schedule, details, mock(LiveStateStore.class), limiter)).build();
    }

    private static RequestPostProcessor from(String ip) {
        return request -> {
            request.setRemoteAddr(ip);
            return request;
        };
    }

    static FlightDetails stanstedToArlanda() {
        return new FlightDetails(
                new FlightEnd("STN", "London Stansted", "1", "12",
                        Instant.parse("2026-12-06T10:05:00Z"),
                        Instant.parse("2026-12-06T10:20:00Z"),
                        Instant.parse("2026-12-06T10:24:00Z")),
                new FlightEnd("ARN", "Stockholm Arlanda", "5", "D18",
                        Instant.parse("2026-12-06T12:50:00Z"), null, null),
                "Expected", "Boeing 737-800", "EI-EMK", Instant.parse("2026-12-06T08:00:00Z"));
    }

    @Test
    void theEleventhRequestInAnHourFromOneClientIsA429WithoutALookup() throws Exception {
        when(details.details("FR4693", TODAY)).thenReturn(Optional.of(stanstedToArlanda()));
        for (int i = 0; i < DetailsRateLimiter.MAX_PER_HOUR; i++) {
            mvc.perform(get("/api/schedule/details").param("flight", "FR4693").param("date", "2026-12-06").with(from("203.0.113.5")))
                    .andExpect(status().isOk());
        }
        mvc.perform(get("/api/schedule/details").param("flight", "FR4693").param("date", "2026-12-06").with(from("203.0.113.5")))
                .andExpect(status().isTooManyRequests())
                .andExpect(header().exists("Retry-After"));
        verify(details, times(DetailsRateLimiter.MAX_PER_HOUR)).details("FR4693", TODAY);

        // another client still gets through
        mvc.perform(get("/api/schedule/details").param("flight", "FR4693").param("date", "2026-12-06").with(from("198.51.100.7")))
                .andExpect(status().isOk());

        // and the first one again once the hour has passed
        clock.advance(Duration.ofHours(1).plusSeconds(1));
        mvc.perform(get("/api/schedule/details").param("flight", "FR4693").param("date", "2026-12-06").with(from("203.0.113.5")))
                .andExpect(status().isOk());
    }

    @Test
    void aMalformedRequestIsA400AndIsNotCounted() throws Exception {
        for (int i = 0; i < DetailsRateLimiter.MAX_PER_HOUR + 2; i++) {
            mvc.perform(get("/api/schedule/details").param("flight", "nope").param("date", "2026-12-06").with(from("203.0.113.9")))
                    .andExpect(status().isBadRequest());
        }
        when(details.details("FR4693", TODAY)).thenReturn(Optional.empty());
        mvc.perform(get("/api/schedule/details").param("flight", "FR4693").param("date", "2026-12-06").with(from("203.0.113.9")))
                .andExpect(status().isNoContent());
    }

    @Test
    void returnsBothEndsAsJson() throws Exception {
        when(details.details("FR4693", TODAY)).thenReturn(Optional.of(stanstedToArlanda()));

        mvc.perform(get("/api/schedule/details").param("flight", "FR4693").param("date", "2026-12-06"))
                .andExpect(status().isOk())
                .andExpect(content().contentTypeCompatibleWith("application/json"))
                .andExpect(jsonPath("$.departure.iata").value("STN"))
                .andExpect(jsonPath("$.departure.gate").value("12"))
                .andExpect(jsonPath("$.arrival.iata").value("ARN"))
                .andExpect(jsonPath("$.arrival.gate").value("D18"))
                .andExpect(jsonPath("$.status").value("Expected"))
                .andExpect(jsonPath("$.aircraftModel").value("Boeing 737-800"));
    }

    @Test
    void upperCasesTheFlightNumberBeforeLookingItUp() throws Exception {
        when(details.details("FR4693", TODAY)).thenReturn(Optional.of(stanstedToArlanda()));

        mvc.perform(get("/api/schedule/details").param("flight", "  fr4693 ").param("date", "2026-12-06"))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.departure.iata").value("STN"));
    }

    @Test
    void aFlightNobodyKnowsYetIsA204() throws Exception {
        when(details.details("FR4693", TODAY)).thenReturn(Optional.empty());

        mvc.perform(get("/api/schedule/details").param("flight", "FR4693").param("date", "2026-12-06"))
                .andExpect(status().isNoContent())
                .andExpect(content().string(""));
    }

    @Test
    void aMalformedFlightNumberIsA400() throws Exception {
        mvc.perform(get("/api/schedule/details").param("flight", "F").param("date", "2026-12-06"))
                .andExpect(status().isBadRequest());
        mvc.perform(get("/api/schedule/details").param("flight", "FR469-3").param("date", "2026-12-06"))
                .andExpect(status().isBadRequest());
        mvc.perform(get("/api/schedule/details").param("date", "2026-12-06"))
                .andExpect(status().isBadRequest());
        verifyNoInteractions(details);
    }

    @Test
    void aDateOutsideTheRangeIsA400() throws Exception {
        mvc.perform(get("/api/schedule/details").param("flight", "FR4693").param("date", "2026-12-20"))
                .andExpect(status().isBadRequest());
        mvc.perform(get("/api/schedule/details").param("flight", "FR4693").param("date", "2026-12-03"))
                .andExpect(status().isBadRequest());
        mvc.perform(get("/api/schedule/details").param("flight", "FR4693").param("date", "yesterday"))
                .andExpect(status().isBadRequest());
        verifyNoInteractions(details);
    }

    @Test
    void yesterdayIsInsideTheRange() throws Exception {
        when(details.details("FR4693", TODAY.minusDays(1))).thenReturn(Optional.of(stanstedToArlanda()));

        mvc.perform(get("/api/schedule/details").param("flight", "FR4693").param("date", "2026-12-05"))
                .andExpect(status().isOk());
    }

    /** A clock the test can move forward. */
    static final class MutableClock extends Clock {
        private Instant now;

        MutableClock(Instant now) {
            this.now = now;
        }

        void advance(Duration by) {
            now = now.plus(by);
        }

        @Override
        public ZoneId getZone() {
            return ZoneOffset.UTC;
        }

        @Override
        public Clock withZone(ZoneId zone) {
            return this;
        }

        @Override
        public Instant instant() {
            return now;
        }
    }
}
