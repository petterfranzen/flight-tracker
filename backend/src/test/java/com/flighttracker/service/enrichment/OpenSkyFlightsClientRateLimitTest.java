package com.flighttracker.service.enrichment;

import com.flighttracker.repository.AppStateRepository;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.dao.DataAccessResourceFailureException;

import java.io.IOException;
import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.time.ZoneId;
import java.time.ZoneOffset;
import java.util.HashMap;
import java.util.Map;
import java.util.Optional;

import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.when;

/**
 * Pins {@link OpenSkyFlightsClient} against OpenSky's own {@code /flights}
 * credit headers. {@code /flights} draws on a separate credit bucket from the
 * agent's {@code /states/all} sweep, and a now-24h lookback always spans a
 * midnight, so a single call here costs far more than a sweep — the client has
 * to read what OpenSky says is left rather than pace blindly and drain the
 * bucket. The client builds its own {@code RestClient}, so it's exercised over
 * the shared {@link StubHttpServer}, with an advanceable {@link Clock} so the
 * 15s pacing and the credit gate can be moved apart without sleeping.
 */
class OpenSkyFlightsClientRateLimitTest {

    private static final String REMAINING = "X-Rate-Limit-Remaining";
    private static final String RETRY_AFTER = "X-Rate-Limit-Retry-After-Seconds";

    private static final int ROUTE_CALLS_PER_DAY = 3;

    private StubHttpServer opensky;
    private MutableClock clock;
    private final SavedState appState = new SavedState();

    @BeforeEach
    void startStub() throws IOException {
        opensky = new StubHttpServer();
        clock = new MutableClock(Instant.now());
    }

    @AfterEach
    void stopStub() {
        opensky.close();
    }

    private OpenSkyFlightsClient client() {
        OpenSkyOAuthTokenProvider tokenProvider = mock(OpenSkyOAuthTokenProvider.class);
        when(tokenProvider.getAccessToken()).thenReturn(Optional.of("test-token"));
        return new OpenSkyFlightsClient(opensky.baseUrl(), tokenProvider, appState, clock, ROUTE_CALLS_PER_DAY);
    }

    @Test
    void aSpentBudgetInTheHeaders_skipsTheNextCall() {
        opensky.reply(200, "[]", Map.of(REMAINING, "0", RETRY_AFTER, "3600"));
        OpenSkyFlightsClient client = client();

        client.fetchRoute("abc123", clock.instant());   // the call that reports the bucket spent
        clock.advance(Duration.ofSeconds(60));           // well past the 15s pace, but inside the 3600s reset

        assertThat(client.fetchRoute("abc123", clock.instant())).isEmpty();
        assertThat(opensky.requests()).singleElement();  // the second call made no request at all
    }

    @Test
    void aThrottleWithAHeader_waitsOutTheAdvertisedReset() {
        opensky.reply(429, "{}", Map.of(RETRY_AFTER, "600"));
        OpenSkyFlightsClient client = client();

        client.fetchRoute("abc123", clock.instant());   // 429 -> back off to the advertised reset
        clock.setNow();                                  // anchor to real time; PollBackoff measures its own wait

        clock.advance(Duration.ofSeconds(400));          // inside the 600s reset
        assertThat(client.fetchRoute("abc123", clock.instant())).isEmpty();
        assertThat(opensky.requests()).singleElement();  // still cooling down — no request sent

        clock.advance(Duration.ofSeconds(201));          // now past the 600s reset
        client.fetchRoute("abc123", clock.instant());

        assertThat(opensky.requests()).hasSize(2);
    }

    @Test
    void noRateLimitHeaders_keepsTheUsualPacing() {
        opensky.reply(200, "[]");
        OpenSkyFlightsClient client = client();

        client.fetchRoute("abc123", clock.instant());
        clock.advance(Duration.ofSeconds(16));           // just past the 15s pace

        client.fetchRoute("abc123", clock.instant());

        assertThat(opensky.requests()).hasSize(2);       // with no headers, nothing is assumed and the call goes out
    }

    @Test
    void routeLookupsStopAtTheirDailyShare_landingChecksDoNot() {
        clock.set(Instant.parse("2026-10-01T10:00:00Z"));
        opensky.reply(200, "[]");
        OpenSkyFlightsClient client = client();
        for (int i = 0; i < ROUTE_CALLS_PER_DAY; i++) {
            assertThat(client.fetchRoute("abc123", clock.instant())).isPresent();
            clock.advance(Duration.ofMinutes(1));
        }

        assertThat(client.fetchRoute("abc123", clock.instant())).as("unanswered, so not remembered as a miss").isEmpty();
        assertThat(opensky.requests()).hasSize(ROUTE_CALLS_PER_DAY);
        for (int i = 0; i < 5; i++) {
            assertThat(client.confirmLanded("abc123", clock.instant()).answered()).isTrue();
            clock.advance(Duration.ofMinutes(1));
        }

        clock.set(Instant.parse("2026-10-02T00:00:00Z"));
        assertThat(client.fetchRoute("abc123", clock.instant())).as("a new day").isPresent();
    }

    @Test
    void aRouteLookupThatIsNotSent_doesNotCount() {
        clock.set(Instant.parse("2026-10-01T10:00:00Z"));
        opensky.reply(200, "[]");
        OpenSkyFlightsClient client = client();
        for (int i = 0; i < 10; i++) client.fetchRoute("abc123", clock.instant());   // one call, nine paced away
        clock.advance(Duration.ofMinutes(1));

        assertThat(client.fetchRoute("abc123", clock.instant())).isPresent();
        assertThat(opensky.requests()).hasSize(2);
    }

    @Test
    void aRestartKeepsTheDaysCount_untilMidnight() {
        clock.set(Instant.parse("2026-10-01T10:00:00Z"));
        opensky.reply(200, "[]");
        for (int i = 0; i < ROUTE_CALLS_PER_DAY; i++) {
            assertThat(client().fetchRoute("abc123", clock.instant())).as("a new client each time").isPresent();
        }

        OpenSkyFlightsClient restarted = client();
        assertThat(restarted.fetchRoute("abc123", clock.instant())).isEmpty();
        assertThat(opensky.requests()).hasSize(ROUTE_CALLS_PER_DAY);
        assertThat(restarted.confirmLanded("abc123", clock.instant()).answered()).isTrue();

        clock.set(Instant.parse("2026-10-02T00:00:00Z"));
        assertThat(client().fetchRoute("abc123", clock.instant())).as("a new day").isPresent();
    }

    @Test
    void withoutACountThatCanBeReadAndSaved_thereIsNoRouteLookup() {
        clock.set(Instant.parse("2026-10-01T10:00:00Z"));
        opensky.reply(200, "[]");

        appState.failing = true;
        assertThat(client().fetchRoute("abc123", clock.instant())).isEmpty();
        assertThat(client().confirmLanded("abc123", clock.instant()).answered()).isTrue();

        appState.failing = false;
        appState.put(OpenSkyFlightsClient.ROUTE_CALLS_KEY, "2026-10-01 x");
        assertThat(client().fetchRoute("abc123", clock.instant())).as("unreadable counts as used up").isEmpty();
        clock.set(Instant.parse("2026-10-02T00:00:00Z"));
        assertThat(client().fetchRoute("abc123", clock.instant())).as("for that day only").isPresent();
    }

    /** app_state without a database; what is in it outlives a client. */
    private static final class SavedState extends AppStateRepository {

        private final Map<String, String> rows = new HashMap<>();
        private boolean failing;

        SavedState() {
            super(null, null);
        }

        @Override public Optional<String> get(String key) {
            if (failing) throw new DataAccessResourceFailureException("database is locked");
            return Optional.ofNullable(rows.get(key));
        }

        @Override public void put(String key, String value) {
            if (failing) throw new DataAccessResourceFailureException("database is locked");
            rows.put(key, value);
        }
    }

    /** A Clock the test advances by hand, so pacing and the credit gate are deterministic without sleeping. */
    private static final class MutableClock extends Clock {

        private Instant instant;

        MutableClock(Instant start) {
            this.instant = start;
        }

        void advance(Duration duration) {
            instant = instant.plus(duration);
        }

        void set(Instant to) {
            instant = to;
        }

        void setNow() {
            instant = Instant.now();
        }

        @Override public ZoneId getZone() { return ZoneOffset.UTC; }

        @Override public Clock withZone(ZoneId zone) { return this; }

        @Override public Instant instant() { return instant; }
    }
}
