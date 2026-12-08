package com.flighttracker.service.agent;

import com.flighttracker.repository.AircraftRepository;
import com.flighttracker.repository.FlightPositionRepository;
import com.flighttracker.service.LiveVisibilityWindows;
import com.flighttracker.service.confirmation.ConfirmationStore;
import com.flighttracker.service.live.LiveStateStore;
import org.junit.jupiter.api.Test;
import org.springframework.context.ApplicationEventPublisher;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.test.util.ReflectionTestUtils;

import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.time.ZoneId;
import java.time.ZoneOffset;
import java.util.List;
import java.util.Optional;

import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.anyInt;
import static org.mockito.ArgumentMatchers.anyList;
import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.when;

/**
 * A parked aircraft keeps reporting the same on-ground spot. The write
 * reduction (PLAN.md §6 item 7) skips the identical row, but the in-memory
 * live entry must still be refreshed: otherwise its observedAt ages out at
 * LONGEST_VISIBILITY, PositionRetentionService evicts it, and the very next
 * sweep report re-adds it as if it had just landed — visible for another
 * 24 h (LANDED_VISIBILITY) and never leaving the map or /api/flights/live.
 * This pins the fix on both write paths: the landedSince streak start (T0)
 * survives every skipped report.
 */
class AuditParkedAircraftTest {

    private static final Instant T0 = Instant.parse("2026-10-01T00:00:00Z");
    private static final Duration SIX_MINUTES = Duration.ofMinutes(6);

    /** A mutable Clock, same shape the other backend tests use. */
    static final class MutableClock extends Clock {
        private Instant now;

        MutableClock(Instant start) {
            this.now = start;
        }

        void setNow(Instant t) {
            this.now = t;
        }

        @Override public ZoneId getZone() { return ZoneOffset.UTC; }
        @Override public Clock withZone(ZoneId zone) { return this; }
        @Override public Instant instant() { return now; }
    }

    private static RawPositionReport parkedReport(Instant observedAt) {
        return new RawPositionReport("4ac9e5", "SAS123", observedAt, 59.65, 17.92,
                0.0, 0.0, 90.0, 0.0, true);
    }

    private static PositionPersistenceService service(LiveStateStore store, MutableClock clock,
                                                      FlightPositionRepository repo, JdbcTemplate jdbc) {
        PositionPersistenceService svc = new PositionPersistenceService(
                mock(AircraftRepository.class), repo, jdbc, mock(ApplicationEventPublisher.class), store, clock);
        ReflectionTestUtils.setField(svc, "skipUnchangedGround", true);
        return svc;
    }

    @Test
    void persistKeepsAParkedAircraftsLandedStreakAcrossSkippedReports() {
        MutableClock clock = new MutableClock(T0);
        LiveStateStore store = new LiveStateStore(mock(JdbcTemplate.class), clock, new ConfirmationStore(120, 5000));
        FlightPositionRepository repo = mock(FlightPositionRepository.class);
        when(repo.insertIgnoringDuplicate(any())).thenAnswer(inv -> Optional.of(inv.getArgument(0)));

        PositionPersistenceService svc = service(store, clock, repo, mock(JdbcTemplate.class));

        Instant end = T0.plus(Duration.ofHours(25));
        for (Instant t = T0; !t.isAfter(end); t = t.plus(SIX_MINUTES)) {
            clock.setNow(t);
            svc.persist("mock", List.of(parkedReport(t)));
        }

        // The retention sweep's own cutover: anything silent past
        // LONGEST_VISIBILITY would be evicted here.
        store.evictSilentBefore(end.minus(LiveVisibilityWindows.LONGEST_VISIBILITY));

        Instant next = end.plus(SIX_MINUTES);
        clock.setNow(next);
        svc.persist("mock", List.of(parkedReport(next)));

        assertThat(store.get("4ac9e5")).hasValueSatisfying(a ->
                assertThat(a.landedSince()).isEqualTo(T0));
    }

    @Test
    void persistBatchKeepsAParkedAircraftsLandedStreakAcrossSkippedReports() {
        MutableClock clock = new MutableClock(T0);
        LiveStateStore store = new LiveStateStore(mock(JdbcTemplate.class), clock, new ConfirmationStore(120, 5000));
        JdbcTemplate jdbc = mock(JdbcTemplate.class);
        when(jdbc.batchUpdate(anyString(), anyList(), anyInt(), any())).thenReturn(new int[][]{{1}});

        PositionPersistenceService svc = service(store, clock, mock(FlightPositionRepository.class), jdbc);

        Instant end = T0.plus(Duration.ofHours(25));
        for (Instant t = T0; !t.isAfter(end); t = t.plus(SIX_MINUTES)) {
            clock.setNow(t);
            svc.persistBatch("mock", List.of(parkedReport(t)));
        }

        store.evictSilentBefore(end.minus(LiveVisibilityWindows.LONGEST_VISIBILITY));

        Instant next = end.plus(SIX_MINUTES);
        clock.setNow(next);
        svc.persistBatch("mock", List.of(parkedReport(next)));

        assertThat(store.get("4ac9e5")).hasValueSatisfying(a ->
                assertThat(a.landedSince()).isEqualTo(T0));
    }
}
