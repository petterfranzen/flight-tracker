package com.flighttracker.service.enrichment;

import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.ValueSource;

import java.io.IOException;
import java.time.Duration;
import java.time.Instant;
import java.util.Arrays;
import java.util.Optional;

import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.when;

/**
 * Pins {@link OpenSkyFlightsClient} against a loopback OpenSky: which flight
 * record in a {@code /flights/aircraft} answer is the one belonging to the
 * current leg (fetchRoute) or confirms it landed (confirmLanded), and how
 * every non-answer degrades to empty rather than failing the caller. The
 * client builds its own RestClient, so it's exercised over the shared
 * {@link StubHttpServer} rather than a MockRestServiceServer.
 *
 * Every test uses a fresh client: the client paces itself to one real call
 * per 15 s per instance (MIN_CALL_INTERVAL), which is itself pinned here.
 */
class OpenSkyFlightsClientTest {

    private StubHttpServer opensky;

    @BeforeEach
    void startStub() throws IOException {
        opensky = new StubHttpServer();
    }

    @AfterEach
    void stopStub() {
        opensky.close();
    }

    private OpenSkyFlightsClient clientWithToken() {
        return client(Optional.of("test-token"));
    }

    /** A fresh client over the stub, with the given token answer. */
    private OpenSkyFlightsClient client(Optional<String> token) {
        OpenSkyOAuthTokenProvider tokenProvider = mock(OpenSkyOAuthTokenProvider.class);
        when(tokenProvider.getAccessToken()).thenReturn(token);
        return new OpenSkyFlightsClient(opensky.baseUrl(), tokenProvider);
    }

    /** One /flights/aircraft element; each airport is a JSON literal (quoted string or {@code null}). */
    private record FlightJson(String icao24, long firstSeen, long lastSeen, String departure, String arrival) {
        String json() {
            return "{\"icao24\":\"" + icao24 + "\",\"firstSeen\":" + firstSeen + ",\"lastSeen\":" + lastSeen
                    + ",\"estDepartureAirport\":" + departure + ",\"estArrivalAirport\":" + arrival + "}";
        }
    }

    private static String listOf(FlightJson... flights) {
        return "[" + String.join(",", Arrays.stream(flights).map(FlightJson::json).toList()) + "]";
    }

    @Test
    void noToken_fetchRouteIsEmptyAndMakesNoRequest() {
        OpenSkyFlightsClient client = client(Optional.empty());

        assertThat(client.fetchRoute("abc123", Instant.now())).isEmpty();
        assertThat(opensky.requests()).isEmpty();
    }

    @Test
    void fetchRouteWithNoLegStart_returnsEmptyAndMakesNoRequest() {
        OpenSkyFlightsClient client = clientWithToken();

        assertThat(client.fetchRoute("abc123", null)).contains(Optional.empty());
        assertThat(opensky.requests()).isEmpty();
    }

    @Test
    void fetchRoute_returnsTheLegMatchingLegStartNotTheOlderFinishedOne() {
        long now = Instant.now().getEpochSecond();
        FlightJson olderLeg = new FlightJson("abc123",
                now - Duration.ofHours(3).toSeconds(), now - Duration.ofHours(2).toSeconds(),
                "\"EDDF\"", "\"ESSA\"");
        FlightJson currentLeg = new FlightJson("abc123",
                now - Duration.ofMinutes(20).toSeconds(), now,
                "\"ESSA\"", "\"EGLL\"");
        opensky.reply(200, listOf(olderLeg, currentLeg));

        assertThat(clientWithToken().fetchRoute("abc123", Instant.ofEpochSecond(now)))
                .contains(Optional.of(new Route("ESSA", null, null, null, "EGLL", null, null, null)));
        assertThat(opensky.requests()).singleElement()
                .satisfies(r -> assertThat(r.method() + " " + r.path()).isEqualTo("GET /flights/aircraft"));
    }

    @Test
    void confirmLanded_returnsTheLastSeenOfALegThatEndedAtOrAfterObservedAt() {
        long now = Instant.now().getEpochSecond();
        FlightJson landed = new FlightJson("abc123", now - Duration.ofMinutes(40).toSeconds(), now,
                "\"ESSA\"", "\"EGLL\"");
        opensky.reply(200, listOf(landed));

        OpenSkyFlightsClient.LandingCheck check = clientWithToken().confirmLanded(
                "abc123", Instant.ofEpochSecond(now - Duration.ofMinutes(10).toSeconds()));
        assertThat(check.answered()).isTrue();
        assertThat(check.landedAt()).contains(Instant.ofEpochSecond(now));
    }

    @Test
    void confirmLanded_ignoresAFlightsLastSeenBeforeObservedAt() {
        long now = Instant.now().getEpochSecond();
        long lastSeen = now - Duration.ofMinutes(30).toSeconds();
        FlightJson old = new FlightJson("abc123", lastSeen - Duration.ofMinutes(40).toSeconds(), lastSeen,
                "\"ESSA\"", "\"EGLL\"");
        opensky.reply(200, listOf(old));

        OpenSkyFlightsClient.LandingCheck check = clientWithToken().confirmLanded(
                "abc123", Instant.ofEpochSecond(now - Duration.ofMinutes(5).toSeconds()));
        assertThat(check.answered()).isTrue();
        assertThat(check.landedAt()).isEmpty();
    }

    @Test
    void serverErrorStatus500_degradesToEmpty() {
        opensky.reply(500, "{}");

        assertThat(clientWithToken().fetchRoute("abc123", Instant.now())).isEmpty();
    }

    @Test
    void notFound_returnsEmptyInnerRoute() {
        opensky.reply(404, "{}");

        assertThat(clientWithToken().fetchRoute("abc123", Instant.now()))
                .contains(Optional.empty());
    }

    @Test
    void secondCallWithinFifteenSeconds_doesNotRequestAgain() {
        long now = Instant.now().getEpochSecond();
        FlightJson leg = new FlightJson("abc123", now - Duration.ofMinutes(5).toSeconds(), now,
                "\"ESSA\"", "\"EGLL\"");
        opensky.reply(200, listOf(leg));
        OpenSkyFlightsClient client = clientWithToken();
        Instant legStart = Instant.ofEpochSecond(now);

        assertThat(client.fetchRoute("abc123", legStart)).isPresent();
        assertThat(client.fetchRoute("abc123", legStart)).isEmpty();

        assertThat(opensky.requests()).singleElement();
    }

    @Test
    void fetchRoute_returnsEmptyInnerRouteWhenTheReplyOnlyHoldsThePreviousLeg() {
        long now = Instant.now().getEpochSecond();
        FlightJson previousLeg = new FlightJson("abc123",
                now - Duration.ofHours(3).toSeconds(), now - Duration.ofHours(2).toSeconds(),
                "\"EDDF\"", "\"ESSA\"");
        opensky.reply(200, listOf(previousLeg));

        // firstSeen is before legStart - 45 min, so this record can't be the
        // current leg even though it's the only one the reply offers.
        // OpenSky answered — the outer is present, and the inner is empty.
        assertThat(clientWithToken().fetchRoute("abc123", Instant.ofEpochSecond(now)))
                .contains(Optional.empty());
    }
}
