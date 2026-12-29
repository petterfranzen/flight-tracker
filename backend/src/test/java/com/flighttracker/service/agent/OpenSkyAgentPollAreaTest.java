package com.flighttracker.service.agent;

import com.flighttracker.dto.Bounds;
import com.flighttracker.observability.PhaseLogger;
import com.flighttracker.service.ViewportService;
import com.flighttracker.service.enrichment.OpenSkyOAuthTokenProvider;
import org.junit.jupiter.api.Test;
import org.springframework.http.MediaType;
import org.springframework.test.web.client.MockRestServiceServer;
import org.springframework.web.client.RestClient;
import org.springframework.web.util.UriComponentsBuilder;

import java.time.Clock;
import java.time.Instant;
import java.time.ZoneOffset;
import java.util.Optional;
import java.util.concurrent.atomic.AtomicReference;

import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.when;
import static org.springframework.test.web.client.response.MockRestResponseCreators.withSuccess;

/** What the hot poll asks OpenSky for: the view, plus the band a plane leaving it is next reported in. */
class OpenSkyAgentPollAreaTest {

    /** The box the hot poll requests for {@code view}; null when it makes no request. */
    private static Bounds polledFor(Bounds view) {
        RestClient.Builder builder = RestClient.builder();
        MockRestServiceServer server = MockRestServiceServer.bindTo(builder).build();
        AtomicReference<Bounds> polled = new AtomicReference<>();
        server.expect(request -> {
            var q = UriComponentsBuilder.fromUri(request.getURI()).build().getQueryParams();
            polled.set(new Bounds(Double.parseDouble(q.getFirst("lamin")), Double.parseDouble(q.getFirst("lamax")),
                    Double.parseDouble(q.getFirst("lomin")), Double.parseDouble(q.getFirst("lomax"))));
        }).andRespond(withSuccess("{\"time\":1,\"states\":[]}", MediaType.APPLICATION_JSON));
        ViewportService viewport = new ViewportService();
        viewport.report(view);
        OpenSkyOAuthTokenProvider tokens = mock(OpenSkyOAuthTokenProvider.class);
        when(tokens.getAccessToken()).thenReturn(Optional.empty());
        new OpenSkyAgent(true, "https://opensky-network.org/api", viewport, tokens, new PhaseLogger(),
                Clock.fixed(Instant.parse("2026-10-12T12:00:00Z"), ZoneOffset.UTC), 360, builder).poll();
        return polled.get();
    }

    @Test
    void thePollCoversAPlaneThatHasJustLeftTheView() {
        assertThat(polledFor(new Bounds(58, 60, 15, 20)).contains(59.0, 20.08)).isTrue();
    }

    @Test
    void theViewSizeLimitIsUnchanged() {
        Bounds atTheLimit = new Bounds(-50, 50, -50, 50);
        assertThat(polledFor(atTheLimit)).isEqualTo(atTheLimit);
        assertThat(polledFor(new Bounds(-50, 50, -50, 50.1))).isNull();
    }
}
