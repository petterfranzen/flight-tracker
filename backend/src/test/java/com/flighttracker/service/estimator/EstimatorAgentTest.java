package com.flighttracker.service.estimator;

import com.flighttracker.dto.Bounds;
import com.flighttracker.model.FlightPosition;
import com.flighttracker.observability.PhaseLogger;
import com.flighttracker.repository.FlightPositionRepository;
import com.flighttracker.service.coverage.CoverageGapEstimator;
import com.flighttracker.service.coverage.GapEstimate;
import com.flighttracker.service.coverage.PollCoverageTracker;
import com.flighttracker.service.coverage.RunwayIndex;
import com.flighttracker.service.coverage.TrackState;
import com.flighttracker.service.enrichment.CallsignRouteService;
import com.flighttracker.service.enrichment.Route;
import com.flighttracker.service.live.LiveAircraft;
import com.flighttracker.service.live.LiveStateStore;
import com.flighttracker.service.live.LiveStateStore.EstimatedPosition;
import com.flighttracker.dto.TrackStatus;
import com.flighttracker.service.training.LandingModel;
import com.flighttracker.service.training.TrackEndFeatures;
import com.flighttracker.service.training.NoLandingModel;
import com.flighttracker.service.training.TrainingDataService;
import ch.qos.logback.classic.Level;
import ch.qos.logback.classic.Logger;
import ch.qos.logback.classic.spi.ILoggingEvent;
import ch.qos.logback.core.read.ListAppender;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.extension.ExtendWith;
import org.mockito.ArgumentCaptor;
import org.mockito.Mock;
import org.mockito.junit.jupiter.MockitoExtension;
import org.slf4j.LoggerFactory;

import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.time.ZoneOffset;
import java.util.List;
import java.util.Optional;
import java.util.Set;

import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.argThat;
import static org.mockito.ArgumentMatchers.eq;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.times;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;

/**
 * No DB: LiveStateStore, the position repository, the runway index and the
 * route cache are mocked; the poll tracker and the gap estimator are real
 * (both are cheap and deterministic). Verifies which estimate EstimatorAgent
 * writes for each aircraft (gap estimate, dead reckoning, clearing a stale
 * estimate, or nothing), the CAS-guard expectation on every write, and the
 * snapshot cache around the gap estimate.
 */
@ExtendWith(MockitoExtension.class)
class EstimatorAgentTest {

    private static final Instant NOW = Instant.parse("2026-10-12T12:00:00Z");
    private static final Bounds WORLDISH = new Bounds(-80, 80, -170, 170);

    @Mock
    private LiveStateStore liveStateStore;
    @Mock
    private FlightPositionRepository positionRepository;
    @Mock
    private RunwayIndex runwayIndex;
    @Mock
    private CallsignRouteService routeService;
    @Mock
    private TrainingDataService training;
    // the default bean: no model, so physics stands
    private LandingModel landingModel = new NoLandingModel();

    // routeService answers Optional.empty() unless a test stubs a route (Mockito's default for Optional)
    private final PollCoverageTracker tracker = new PollCoverageTracker();

    private static LiveAircraft airborne(String icao24, double lat, double lon, Instant observedAt) {
        return new LiveAircraft(1L, icao24, "SAS123", observedAt, lat, lon,
                10_000.0, 200.0, 90.0, 0.0, false, "opensky", null, null, null, null, null);
    }

    private static LiveAircraft onGround(String icao24, Instant observedAt) {
        return new LiveAircraft(2L, icao24, "SAS456", observedAt, 59.0, 18.0,
                0.0, 0.0, null, 0.0, true, "opensky", observedAt, null, null, null, null);
    }

    private static Route routeTo(double destLat, double destLon) {
        return new Route(null, null, null, null, "ESSA", "Arlanda", destLat, destLon);
    }

    private EstimatorAgent newAgent() {
        return newAgent(300);
    }

    /** A real PhaseLogger rather than a mock: it only writes a log line (see PhaseLoggerTest). */
    private EstimatorAgent newAgent(int maxSnapshotLoadsPerTick) {
        return new EstimatorAgent(liveStateStore, new PhaseLogger(), Clock.fixed(NOW, ZoneOffset.UTC), tracker,
                positionRepository, runwayIndex, new CoverageGapEstimator(), routeService, training, landingModel,
                60, 10, maxSnapshotLoadsPerTick, 50);
    }

    private void givenLive(LiveAircraft... live) {
        when(liveStateStore.liveAircraft(any(), any())).thenReturn(List.of(live));
    }

    private static FlightPosition report(String icao24, Instant at, double lat, double lon) {
        return new FlightPosition(icao24, "SAS123", at, lat, lon, 10_000.0, 200.0, 90.0, 0.0, false, "opensky");
    }

    // ---- dead reckoning (aircraft not in a gap)

    @Test
    void emptyLiveSet_noWriteIssued() {
        givenLive();

        newAgent().refresh();

        verify(liveStateStore, never()).writeEstimate(any(), any(), any());
        verify(liveStateStore, never()).writeGapEstimate(any(), any(), any());
    }

    @Test
    void eligibleAircraft_projectsFromTheRawReportTowardsTheCallsignRouteDestination() {
        Instant observedAt = NOW.minus(Duration.ofMinutes(5));
        // The display position is already a stale estimate; only the raw report must be projected.
        LiveAircraft a = new LiveAircraft(1L, "abc123", "SAS123", observedAt, 0.0, 0.0,
                10_000.0, 200.0, 90.0, 0.0, false, "opensky", null, 5.0, 5.0, NOW.minusSeconds(30), null);
        givenLive(a);
        when(routeService.routeFor(any(), eq("SAS123"))).thenReturn(Optional.of(routeTo(0.0, 90.0))); // far east, won't clip

        newAgent().refresh();

        ArgumentCaptor<EstimatedPosition> estimate = ArgumentCaptor.forClass(EstimatedPosition.class);
        verify(liveStateStore).writeEstimate(eq("abc123"), eq(observedAt), estimate.capture());
        assertThat(estimate.getValue().at()).isEqualTo(NOW);
        assertThat(estimate.getValue().latitude()).isCloseTo(0.0, org.assertj.core.data.Offset.offset(0.01));
        // 200 m/s for 300 s due east from lon 0 is about 0.54 degrees, not 5.5
        assertThat(estimate.getValue().longitude()).isBetween(0.4, 0.7);
        verify(liveStateStore, never()).writeGapEstimate(any(), any(), any());
    }

    @Test
    void aircraftWithoutARoute_neverEstimated_writeSkippedEntirely() {
        givenLive(airborne("abc123", 0.0, 0.0, NOW.minus(Duration.ofHours(1))));

        newAgent().refresh();

        verify(liveStateStore, never()).writeEstimate(any(), any(), any());
    }

    @Test
    void ineligibleAircraftWithStaleEstimate_clearsItToNullRatherThanSkipping() {
        Instant observedAt = NOW.minus(Duration.ofHours(1));
        givenLive(onGround("def456", observedAt));
        when(liveStateStore.icao24sWithEstimate()).thenReturn(Set.of("def456"));

        newAgent().refresh();

        verify(liveStateStore).writeEstimate("def456", observedAt, EstimatedPosition.CLEAR);
    }

    @Test
    void eligibleAndStaleEstimateAircraft_bothWrittenWithCorrectValues() {
        Instant observedAt = NOW.minus(Duration.ofHours(1));
        givenLive(airborne("abc123", 0.0, 0.0, observedAt), onGround("def456", observedAt));
        when(routeService.routeFor(any(), eq("SAS123"))).thenReturn(Optional.of(routeTo(0.0, 90.0)));
        when(liveStateStore.icao24sWithEstimate()).thenReturn(Set.of("def456"));

        newAgent().refresh();

        verify(liveStateStore).writeEstimate(eq("abc123"), eq(observedAt),
                argThat(e -> e.latitude() != null && e.longitude() != null && e.at() != null));
        verify(liveStateStore).writeEstimate("def456", observedAt, EstimatedPosition.CLEAR);
        verify(liveStateStore, times(2)).writeEstimate(any(), any(), any());
    }

    // ---- rotorcraft (OpenSky extended category 8)

    /** An airborne aircraft at 60 m/s (clear of the 20 m/s floor) with the given emitter category. */
    private static LiveAircraft at60(Instant observedAt, Integer category) {
        return new LiveAircraft(1L, "abc123", "SAS123", observedAt, 0.0, 0.0,
                10_000.0, 60.0, 90.0, 0.0, false, "opensky", null, null, null, null, null, category);
    }

    @Test
    void rotorcraftCategory8_isNeverDeadReckoned() {
        Instant observedAt = NOW.minus(Duration.ofMinutes(5));
        givenLive(at60(observedAt, 8));
        when(liveStateStore.icao24sWithEstimate()).thenReturn(Set.of("abc123"));

        newAgent().refresh();

        // No projection — a hovering helicopter's last real position stands —
        // and any stale projection is cleared rather than re-projected.
        verify(liveStateStore).writeEstimate("abc123", observedAt, EstimatedPosition.CLEAR);
        verify(liveStateStore, never()).writeEstimate(eq("abc123"), eq(observedAt),
                argThat(e -> e.latitude() != null));
    }

    @Test
    void rotorcraftCategory8_inACoverageGap_getsNoEstimate() {
        Instant observedAt = NOW.minusSeconds(300);
        givenLive(at60(observedAt, 8));
        // Put it in a coverage gap: a covering poll completed well after the last report.
        tracker.recordPoll(NOW.minusSeconds(20), WORLDISH);

        newAgent().refresh();

        // A rotorcraft in a gap gets no gap estimate and no dead-reckoned estimate.
        verify(liveStateStore, never()).writeGapEstimate(any(), any(), any());
        verify(liveStateStore, never()).writeEstimate(eq("abc123"), any(),
                argThat(e -> e.latitude() != null));
    }

    @Test
    void fixedWingCategoryNull_isStillDeadReckoned() {
        assertDeadReckoned(at60(NOW.minus(Duration.ofMinutes(5)), null));
    }

    @Test
    void fixedWingCategory3_isStillDeadReckoned() {
        assertDeadReckoned(at60(NOW.minus(Duration.ofMinutes(5)), 3));
    }

    private void assertDeadReckoned(LiveAircraft a) {
        givenLive(a);
        when(routeService.routeFor(any(), eq("SAS123"))).thenReturn(Optional.of(routeTo(0.0, 90.0)));

        newAgent().refresh();

        ArgumentCaptor<EstimatedPosition> estimate = ArgumentCaptor.forClass(EstimatedPosition.class);
        verify(liveStateStore).writeEstimate(eq("abc123"), eq(a.observedAt()), estimate.capture());
        assertThat(estimate.getValue().latitude()).isNotNull();
        assertThat(estimate.getValue().longitude()).isNotNull();
        assertThat(estimate.getValue().at()).isEqualTo(NOW);
    }

    // ---- coverage gaps

    @Test
    void covered_butReportedWithinTheGraceAfterTheLastPoll_isNotAGap() {
        Instant observedAt = NOW.minusSeconds(300);
        givenLive(airborne("abc123", 59.0, 18.0, observedAt));
        tracker.recordPoll(observedAt.plusSeconds(30), null); // 30 s < the 60 s grace

        newAgent().refresh();

        verify(liveStateStore, never()).writeGapEstimate(any(), any(), any());
        verify(positionRepository, never()).findByIcao24AndObservedAtBetween(any(), any(), any());
    }

    @Test
    void hotPollThatDidNotCoverThePosition_isNotAGap() {
        givenLive(airborne("abc123", 59.0, 18.0, NOW.minusSeconds(300)));
        tracker.recordPoll(NOW.minusSeconds(10), new Bounds(0, 10, 0, 10));

        newAgent().refresh();

        verify(liveStateStore, never()).writeGapEstimate(any(), any(), any());
    }

    @Test
    void onGroundAircraft_isNeverInAGap() {
        givenLive(onGround("def456", NOW.minusSeconds(300)));
        tracker.recordPoll(NOW.minusSeconds(10), null);

        newAgent().refresh();

        verify(liveStateStore, never()).writeGapEstimate(any(), any(), any());
    }

    @Test
    void airborneAircraftMissedByACoveringPoll_getsAGapEstimateGuardedByObservedAt() {
        Instant observedAt = NOW.minusSeconds(300);
        LiveAircraft a = airborne("abc123", 59.0, 18.0, observedAt);
        givenLive(a);
        tracker.recordPoll(NOW.minusSeconds(20), WORLDISH);
        when(positionRepository.findByIcao24AndObservedAtBetween("abc123", observedAt.minus(Duration.ofMinutes(10)), observedAt))
                .thenReturn(List.of(
                        report("abc123", observedAt.minusSeconds(60), 59.0, 17.98),
                        report("abc123", observedAt.minusSeconds(30), 59.0, 17.99),
                        report("abc123", observedAt, 59.0, 18.0))); // the live report itself, must not be doubled

        newAgent().refresh();

        ArgumentCaptor<GapEstimate> gap = ArgumentCaptor.forClass(GapEstimate.class);
        verify(liveStateStore).writeGapEstimate(eq("abc123"), eq(observedAt), gap.capture());
        assertThat(gap.getValue().state()).isEqualTo(TrackState.COVERAGE_LOST);
        assertThat(gap.getValue().at()).isEqualTo(NOW);
        assertThat(gap.getValue().estLon()).isGreaterThan(18.0); // dead-reckoned east, along its track
        verify(runwayIndex).near(59.0, 18.0, 50_000.0);
        verify(liveStateStore, never()).writeEstimate(any(), any(), any());
    }

    private LiveAircraft givenGapAircraftWithSnapshot() {
        Instant observedAt = NOW.minusSeconds(300);
        LiveAircraft a = airborne("abc123", 59.0, 18.0, observedAt);
        givenLive(a);
        tracker.recordPoll(NOW.minusSeconds(20), WORLDISH);
        when(positionRepository.findByIcao24AndObservedAtBetween("abc123", observedAt.minus(Duration.ofMinutes(10)), observedAt))
                .thenReturn(List.of(report("abc123", observedAt.minusSeconds(30), 59.0, 17.99)));
        return a;
    }

    @Test
    void noLandingModel_keepsThePhysicsEstimate_andHandsItToTraining() {
        LiveAircraft a = givenGapAircraftWithSnapshot();
        EstimatorAgent agent = newAgent();

        agent.refresh();
        agent.refresh();

        ArgumentCaptor<GapEstimate> gap = ArgumentCaptor.forClass(GapEstimate.class);
        verify(liveStateStore, times(2)).writeGapEstimate(eq("abc123"), eq(a.observedAt()), gap.capture());
        assertThat(gap.getValue().probabilitySource()).isEqualTo("physics");
        assertThat(gap.getValue().landingProbability()).isEqualTo(0.0);
        assertThat(TrackStatus.from(withGap(a, gap.getValue())).source()).isEqualTo("physics");

        ArgumentCaptor<TrackEndFeatures> features = ArgumentCaptor.forClass(TrackEndFeatures.class);
        verify(training).onGapEstimate(eq(a), features.capture(), eq(true));   // the tick that loaded the snapshot
        verify(training).onGapEstimate(eq(a), any(), eq(false));               // the tick that reused it
        assertThat(features.getValue().icao24()).isEqualTo("abc123");
        assertThat(features.getValue().lastObservedAt()).isEqualTo(a.observedAt());
        assertThat(features.getValue().pointCount()).isEqualTo(2);
        assertThat(features.getValue().estimatorModel()).isEqualTo(CoverageGapEstimator.MODEL);
        verify(training, times(2)).reconcile(eq(Set.of("abc123")), any());
        verify(training, times(2)).flush();
    }

    @Test
    void landingModelAnswer_replacesTheProbabilityAndMarksTheSourceAsModel() {
        LiveAircraft a = givenGapAircraftWithSnapshot();
        List<TrackEndFeatures> asked = new java.util.ArrayList<>();
        landingModel = features -> {
            asked.add(features);
            return Optional.of(0.8);
        };

        newAgent().refresh();

        ArgumentCaptor<GapEstimate> gap = ArgumentCaptor.forClass(GapEstimate.class);
        verify(liveStateStore).writeGapEstimate(eq("abc123"), eq(a.observedAt()), gap.capture());
        assertThat(gap.getValue().landingProbability()).isEqualTo(0.8);
        assertThat(gap.getValue().probabilitySource()).isEqualTo("model");
        assertThat(gap.getValue().state()).isEqualTo(TrackState.COVERAGE_LOST); // the physics state stays
        assertThat(gap.getValue().confidence()).isCloseTo(0.2, org.assertj.core.data.Offset.offset(1e-9));
        assertThat(asked).hasSize(1);
        assertThat(asked.get(0).landingProbability()).isEqualTo(0.0); // the model sees the physics output
        assertThat(TrackStatus.from(withGap(a, gap.getValue())).source()).isEqualTo("model");
    }

    @Test
    void trainingFailure_doesNotStopTheEstimate() {
        LiveAircraft a = givenGapAircraftWithSnapshot();
        org.mockito.Mockito.doThrow(new IllegalStateException("db down")).when(training).onGapEstimate(any(), any(), org.mockito.ArgumentMatchers.anyBoolean());

        newAgent().refresh();

        verify(liveStateStore).writeGapEstimate(eq("abc123"), eq(a.observedAt()), any());
    }

    private static LiveAircraft withGap(LiveAircraft a, GapEstimate gap) {
        return new LiveAircraft(a.id(), a.icao24(), a.callsign(), a.observedAt(), a.latitude(), a.longitude(),
                a.altitudeM(), a.velocityMs(), a.headingDeg(), a.verticalRateMs(), a.onGround(), a.agentSource(),
                a.landedSince(), gap.estLat(), gap.estLon(), gap.at(), gap);
    }

    @Test
    void gapSnapshot_isReadOncePerObservedAt_andAgainWhenTheReportChanges() {
        Instant first = NOW.minusSeconds(300);
        Instant second = NOW.minusSeconds(200);
        tracker.recordPoll(NOW.minusSeconds(5), null);
        EstimatorAgent agent = newAgent();

        givenLive(airborne("abc123", 59.0, 18.0, first));
        agent.refresh();
        agent.refresh();
        verify(positionRepository, times(1)).findByIcao24AndObservedAtBetween(any(), any(), any());

        givenLive(airborne("abc123", 59.0, 18.1, second)); // a new real report, then silent again
        agent.refresh();
        verify(positionRepository, times(2)).findByIcao24AndObservedAtBetween(any(), any(), any());
        verify(liveStateStore, times(3)).writeGapEstimate(eq("abc123"), any(), any());
    }

    @Test
    void gapSnapshot_isDroppedWhenTheAircraftLeavesTheLiveSet() {
        Instant observedAt = NOW.minusSeconds(300);
        tracker.recordPoll(NOW.minusSeconds(5), null);
        EstimatorAgent agent = newAgent();
        LiveAircraft a = airborne("abc123", 59.0, 18.0, observedAt);

        givenLive(a);
        agent.refresh();
        givenLive(airborne("other99", 10.0, 10.0, NOW.minusSeconds(5))); // abc123 evicted
        agent.refresh();
        givenLive(a);
        agent.refresh();

        verify(positionRepository, times(2)).findByIcao24AndObservedAtBetween(eq("abc123"), any(), any());
    }

    @Test
    void newSnapshotLoadsPerTick_areCapped_andTheRestWaitForTheNextTick() {
        Instant observedAt = NOW.minusSeconds(300);
        tracker.recordPoll(NOW.minusSeconds(5), null);
        givenLive(airborne("aaa111", 59.0, 18.0, observedAt),
                airborne("bbb222", 59.1, 18.0, observedAt),
                airborne("ccc333", 59.2, 18.0, observedAt));
        EstimatorAgent agent = newAgent(2);

        agent.refresh();
        verify(positionRepository, times(2)).findByIcao24AndObservedAtBetween(any(), any(), any());
        verify(liveStateStore, times(2)).writeGapEstimate(any(), any(), any());

        agent.refresh(); // the first two are cached; the third gets this tick's budget
        verify(positionRepository, times(3)).findByIcao24AndObservedAtBetween(any(), any(), any());
        verify(liveStateStore, times(5)).writeGapEstimate(any(), any(), any());
    }

    @Test
    void snapshotLoadFailures_logOneWarnSummaryPerTick_andTheStacksAtDebug() {
        Logger logger = (Logger) LoggerFactory.getLogger(EstimatorAgent.class);
        Level before = logger.getLevel();
        ListAppender<ILoggingEvent> logs = new ListAppender<>();
        logs.start();
        logger.addAppender(logs);
        logger.setLevel(Level.DEBUG);
        try {
            Instant observedAt = NOW.minusSeconds(300);
            tracker.recordPoll(NOW.minusSeconds(5), null);
            givenLive(airborne("aaa111", 59.0, 18.0, observedAt),
                    airborne("bbb222", 59.1, 18.0, observedAt),
                    airborne("ccc333", 59.2, 18.0, observedAt));
            when(positionRepository.findByIcao24AndObservedAtBetween(any(), any(), any()))
                    .thenThrow(new IllegalStateException("db is down"));

            newAgent().refresh();

            List<ILoggingEvent> warns = logs.list.stream().filter(e -> e.getLevel() == Level.WARN).toList();
            assertThat(warns).hasSize(1);
            assertThat(warns.get(0).getFormattedMessage()).contains("3 of 3").contains("aaa111").contains("db is down");
            assertThat(warns.get(0).getThrowableProxy()).isNull();
            List<ILoggingEvent> stacks = logs.list.stream()
                    .filter(e -> e.getLevel() == Level.DEBUG && e.getThrowableProxy() != null).toList();
            assertThat(stacks).hasSize(3);
        } finally {
            logger.detachAppender(logs);
            logger.setLevel(before);
        }
    }
}
