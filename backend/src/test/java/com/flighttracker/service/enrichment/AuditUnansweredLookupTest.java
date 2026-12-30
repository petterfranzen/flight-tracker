package com.flighttracker.service.enrichment;

import com.flighttracker.repository.AppStateRepository;
import com.flighttracker.model.Aircraft;
import com.flighttracker.repository.AircraftRepository;
import org.junit.jupiter.api.Test;

import java.time.Clock;
import java.time.Instant;
import java.time.ZoneOffset;
import java.util.Optional;

import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.ArgumentMatchers.eq;
import static org.mockito.ArgumentMatchers.isNull;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;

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
                mock(CallsignRouteService.class), new AircraftDirectory(), Clock.fixed(NOW, ZoneOffset.UTC));
    }

    @Test
    void adsbdbOutageDoesNotStampMetadataFetched() throws Exception {
        try (StubHttpServer stub = new StubHttpServer()) {
            stub.reply(500, "{}");

            service(stub).enrichSynchronously("4ac9e5");

            verify(repo, never()).updateEnrichment(anyString(), any(), any());
        }
    }

    @Test
    void throttledLookupDoesNotStampMetadataFetched() throws Exception {
        try (StubHttpServer stub = new StubHttpServer()) {
            stub.reply(429, "{}");

            service(stub).enrichSynchronously("4ac9e5");

            verify(repo, never()).updateEnrichment(anyString(), any(), any());
        }
    }

    @Test
    void definiteMissStillStampsMetadataFetched() throws Exception {
        try (StubHttpServer stub = new StubHttpServer()) {
            stub.reply(404, "{\"response\":\"unknown aircraft\"}");

            service(stub).enrichSynchronously("4ac9e5");

            verify(repo).updateEnrichment(eq("4ac9e5"), isNull(), eq(NOW));
        }
    }

    @Test
    void skippedLandingCallIsNotRecordedAsChecked() throws Exception {
        try (StubHttpServer stub = new StubHttpServer()) {
            stub.reply(200, "[]");
            Instant observed = NOW.plusSeconds(60);

            OpenSkyOAuthTokenProvider tokenProvider = mock(OpenSkyOAuthTokenProvider.class);
            when(tokenProvider.getAccessToken()).thenReturn(Optional.of("t"));
            OpenSkyFlightsClient flights = new OpenSkyFlightsClient(
                    stub.baseUrl(), tokenProvider, mock(AppStateRepository.class),
                    Clock.fixed(NOW, ZoneOffset.UTC), 100);

            AircraftRepository repo = mock(AircraftRepository.class);
            when(repo.findById("4ac9e5")).thenReturn(Optional.of(
                    new Aircraft("4ac9e5", null, null, null, null, null, null, null,
                            null, null, null, null, null, null, null, null, null)));

            CallsignRouteService callsignRoutes = mock(CallsignRouteService.class);
            when(callsignRoutes.routeFor(any(), any())).thenReturn(Optional.empty());
            AirportLookupService airportLookup = mock(AirportLookupService.class);
            when(airportLookup.lookup(any())).thenReturn(Optional.empty());

            AircraftEnrichmentService service = new AircraftEnrichmentService(
                    repo, mock(AdsbdbClient.class), flights, airportLookup, callsignRoutes, new AircraftDirectory(),
                    Clock.fixed(NOW, ZoneOffset.UTC));

            // First call exhausts the pacing gate.
            service.routeFor("4ac9e5", null, observed.minusSeconds(3600));

            // Second call is skipped by pacing — must not stamp the DB.
            service.checkLandingIfNeeded("4ac9e5", observed);

            verify(repo, never()).updateLandingCheck(anyString(), any(), any());
        }
    }
}
