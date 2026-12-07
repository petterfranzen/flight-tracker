package com.flighttracker.service.agent;

import com.flighttracker.dto.Bounds;
import com.flighttracker.observability.PhaseLogger;
import com.flighttracker.service.ViewportService;
import com.flighttracker.service.enrichment.OpenSkyOAuthTokenProvider;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.http.MediaType;
import org.springframework.test.web.client.MockRestServiceServer;
import org.springframework.web.client.RestClient;

import java.time.Clock;
import java.time.Instant;
import java.time.ZoneOffset;
import java.util.Optional;

import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.when;
import static org.springframework.test.web.client.ExpectedCount.once;
import static org.springframework.test.web.client.match.MockRestRequestMatchers.requestTo;
import static org.springframework.test.web.client.response.MockRestResponseCreators.withSuccess;

/**
 * OpenSky's extended state vector carries the ADS-B emitter category at
 * index 17 (8 = rotorcraft). A plain state vector is shorter and must parse
 * as a null category rather than throwing.
 */
class OpenSkyCategoryTest {

    private static final String BASE = "https://opensky-network.org/api";
    private static final String STATES = BASE + "/states/all?extended=1";
    private static final Instant NOW = Instant.parse("2026-10-12T12:00:00Z");

    private MockRestServiceServer server;
    private RestClient.Builder builder;

    @BeforeEach
    void setUp() {
        builder = RestClient.builder();
        server = MockRestServiceServer.bindTo(builder).build();
    }

    private OpenSkyAgent agent() {
        ViewportService viewport = mock(ViewportService.class);
        when(viewport.current()).thenReturn(new Bounds(55, 69, 10, 25));
        OpenSkyOAuthTokenProvider tokens = mock(OpenSkyOAuthTokenProvider.class);
        when(tokens.getAccessToken()).thenReturn(Optional.empty());
        return new OpenSkyAgent(true, BASE, viewport, tokens, new PhaseLogger(),
                Clock.fixed(NOW, ZoneOffset.UTC), 360, builder);
    }

    /** A state vector of exactly {@code size} elements, index 17 = 8 when present. */
    private static String body(int size) {
        StringBuilder vector = new StringBuilder();
        vector.append("[\"abc123\",\"SAS1\",1791230400,1791230400,1791230400,18.0,59.0,"
                + "10000.0,false,200.0,90.0,0.0");
        for (int i = 12; i < size; i++) {
            vector.append(i == 17 ? ",8" : ",null");
        }
        vector.append("]");
        return "{\"time\":1791230400,\"states\":[" + vector + "]}";
    }

    /** The category on the one aircraft the global sweep parses out of a vector of this size. */
    private Integer categoryFrom(int size) {
        server.expect(once(), requestTo(STATES))
                .andRespond(withSuccess(body(size), MediaType.APPLICATION_JSON));
        return agent().pollGlobal().get(0).category();
    }

    @Test
    void extendedStateVector_exposesTheRotorcraftCategory() {
        assertThat(categoryFrom(18)).isEqualTo(8);
    }

    @Test
    void shortStateVector_withoutTheCategory_parsesAsNull() {
        assertThat(categoryFrom(12)).isNull();
    }
}
