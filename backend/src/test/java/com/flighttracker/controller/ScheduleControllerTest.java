package com.flighttracker.controller;

import com.flighttracker.dto.FlightStatus;
import com.flighttracker.service.live.PlaneOfFlight;
import com.flighttracker.service.schedule.DetailsRateLimiter;
import com.flighttracker.service.schedule.FlightDetailsService;
import com.flighttracker.service.schedule.FlightScheduleService;
import com.flighttracker.service.schedule.ScheduledFlight;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.http.HttpStatus;
import org.springframework.http.ResponseEntity;
import org.springframework.web.server.ResponseStatusException;

import java.time.Instant;
import java.time.LocalDate;
import java.util.List;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.eq;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;

class ScheduleControllerTest {

    private static final LocalDate TODAY = LocalDate.of(2026, 11, 19);

    private final FlightScheduleService schedule = mock(FlightScheduleService.class);
    private final PlaneOfFlight planes = mock(PlaneOfFlight.class);
    private final ScheduleController controller = new ScheduleController(schedule, mock(FlightDetailsService.class), planes, mock(DetailsRateLimiter.class));

    @BeforeEach
    void setUp() {
        when(schedule.available()).thenReturn(true);
        when(schedule.today()).thenReturn(TODAY);
        when(planes.addTo(any())).thenAnswer(call -> call.getArgument(0));
    }

    @Test
    void unavailableWithoutAnApiKey() {
        when(schedule.available()).thenReturn(false);
        assertStatus(() -> controller.search("BA778", null, null, null, null), HttpStatus.SERVICE_UNAVAILABLE);
    }

    @Test
    void rejectsABadDateAndAMissingQuery() {
        assertStatus(() -> controller.search("BA778", null, null, null, "19/11/2026"), HttpStatus.BAD_REQUEST);
        assertStatus(() -> controller.search(" ", "LHR", null, null, null), HttpStatus.BAD_REQUEST);
        assertStatus(() -> controller.search(null, null, "ARN", null, null), HttpStatus.BAD_REQUEST);
        verify(schedule, never()).byRoute(any(), any(), any(), any());
    }

    @Test
    void byFlightNumberOnTodayByDefault() {
        ScheduledFlight f = flight(null, null);
        when(schedule.byFlightNumber(eq("BA778"), eq(TODAY), eq(List.of("ARN", "GOT")), any())).thenReturn(List.of(f));

        ResponseEntity<List<ScheduledFlight>> r = controller.search("BA778", "LHR", "ARN", " ARN, ,GOT ", "  ");
        assertThat(r.getBody()).containsExactly(f);
        assertThat(r.getHeaders().getFirst(ScheduleController.STATUS_HEADER)).isEqualTo("ok");
    }

    @Test
    void byRouteOnTheGivenDate() {
        when(schedule.byRoute(eq(List.of("LHR", "LGW")), eq(List.of("ARN")), eq(LocalDate.of(2026, 11, 20)), any()))
                .thenReturn(List.of());
        assertThat(controller.search(null, "LHR,LGW", "ARN", null, " 2026-11-20 ").getBody()).isEmpty();
    }

    @Test
    void everyRowSaysWhatTheFlightIsDoing() {
        ScheduledFlight f = flight("BAW778", Instant.now());
        ScheduledFlight live = f.withLive("cccccc", new FlightStatus(FlightStatus.State.QUIET, null, Instant.now()));
        when(schedule.byFlightNumber(eq("BA778"), eq(TODAY), eq(List.of()), any())).thenReturn(List.of(f));
        when(planes.addTo(f)).thenReturn(live);
        assertThat(controller.search("BA778", null, null, null, null).getBody()).containsExactly(live);
    }

    private static ScheduledFlight flight(String callsign, Instant scheduled) {
        return new ScheduledFlight("BA778", callsign, "A", "ARN", "LHR", "ARN",
                scheduled, null, null, null, null, null, null, null, false, null);
    }

    private static void assertStatus(Runnable call, HttpStatus status) {
        assertThatThrownBy(call::run).isInstanceOfSatisfying(ResponseStatusException.class,
                e -> assertThat(e.getStatusCode()).isEqualTo(status));
    }
}
