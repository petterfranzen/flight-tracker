package com.flighttracker.service.enrichment;

import com.flighttracker.repository.AircraftRepository;
import org.junit.jupiter.api.Test;

import java.time.Clock;
import java.time.Instant;
import java.time.ZoneOffset;

import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.ArgumentMatchers.eq;
import static org.mockito.ArgumentMatchers.isNull;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.verify;

/**
 * An unanswered adsbdb lookup — a throttled or failed call, as opposed to a
 * definite "adsbdb doesn't know this aircraft" — must not stamp
 * metadataFetchedAt. AircraftController only ever enriches while that stamp
 * is null, and nothing else re-enriches, so stamping on an outage would
 * blank the dossier's registration/model/operator for as long as the row
 * lives (aircraft rows are only pruned after 7 days with no positions).
 */
class AuditUnansweredLookupTest {

    private static final Instant NOW = Instant.parse("2026-10-01T12:00:00Z");

    private final AircraftRepository repo = mock(AircraftRepository.class);

    /** A real AdsbdbClient against a loopback stub, with everything else mocked. */
    private AircraftEnrichmentService service(StubHttpServer stub) {
        return new AircraftEnrichmentService(
                repo, new AdsbdbClient(stub.baseUrl()),
                mock(OpenSkyFlightsClient.class), mock(AirportLookupService.class),
                mock(CallsignRouteService.class), Clock.fixed(NOW, ZoneOffset.UTC));
    }

    @Test
    void adsbdbOutageDoesNotStampMetadataFetched() throws Exception {
        try (StubHttpServer stub = new StubHttpServer()) {
            stub.reply(500, "{}");

            service(stub).enrichSynchronously("4ac9e5", "SAS123");

            verify(repo, never()).updateEnrichment(anyString(), any(), any());
        }
    }

    @Test
    void throttledLookupDoesNotStampMetadataFetched() throws Exception {
        try (StubHttpServer stub = new StubHttpServer()) {
            stub.reply(429, "{}");

            service(stub).enrichSynchronously("4ac9e5", "SAS123");

            verify(repo, never()).updateEnrichment(anyString(), any(), any());
        }
    }

    @Test
    void definiteMissStillStampsMetadataFetched() throws Exception {
        try (StubHttpServer stub = new StubHttpServer()) {
            stub.reply(404, "{\"response\":\"unknown aircraft\"}");

            service(stub).enrichSynchronously("4ac9e5", "SAS123");

            verify(repo).updateEnrichment(eq("4ac9e5"), isNull(), eq(NOW));
        }
    }
}
