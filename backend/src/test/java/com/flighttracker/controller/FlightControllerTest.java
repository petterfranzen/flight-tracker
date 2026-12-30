package com.flighttracker.controller;

import com.flighttracker.dto.LiveFlight;
import com.flighttracker.dto.LiveOverview;
import com.flighttracker.dto.TrackStatus;
import com.flighttracker.model.Airport;
import tools.jackson.databind.json.JsonMapper;
import tools.jackson.databind.cfg.DateTimeFeature;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.ObjectMapper;
import com.flighttracker.model.FlightPosition;
import com.flighttracker.repository.AirportRepository;
import com.flighttracker.repository.FlightPositionRepository;
import com.flighttracker.service.FlightPhaseClassifier.FlightPhase;
import com.flighttracker.service.FlightPhases;
import com.flighttracker.service.ViewportService;
import org.springframework.http.ResponseEntity;
import com.flighttracker.service.enrichment.AircraftEnrichmentService;
import com.flighttracker.service.enrichment.AircraftInfo;
import com.flighttracker.service.enrichment.Route;
import com.flighttracker.dto.FlightStatus;
import com.flighttracker.service.agent.RawPositionReport;
import com.flighttracker.service.confirmation.ArrivalInfo;
import com.flighttracker.service.confirmation.Confirmation;
import com.flighttracker.service.confirmation.ConfirmationStore;
import com.flighttracker.service.coverage.GapEstimate;
import com.flighttracker.service.coverage.LastSeenAirport;
import com.flighttracker.service.coverage.TrackState;
import com.flighttracker.service.enrichment.AircraftEnrichmentService;
import com.flighttracker.service.enrichment.AircraftInfo;
import com.flighttracker.service.enrichment.Route;
import com.flighttracker.service.live.FlightStates;
import com.flighttracker.service.live.LiveAircraft;
import com.flighttracker.service.live.LiveAircraftInfo;
import com.flighttracker.service.live.LiveFlightSearch;
import com.flighttracker.service.live.LiveStateStore;
import com.flighttracker.service.live.PlaneAllowance;
import org.assertj.core.groups.Tuple;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.extension.ExtendWith;
import org.mockito.Mock;
import org.mockito.junit.jupiter.MockitoExtension;

import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.time.ZoneOffset;
import java.util.Arrays;
import java.util.List;
import java.util.Map;
import java.util.Optional;
import java.util.Set;
import java.util.function.Function;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.tuple;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.anyDouble;
import static org.mockito.ArgumentMatchers.anyInt;
import static org.mockito.ArgumentMatchers.eq;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.verifyNoInteractions;
import static org.mockito.Mockito.verifyNoInteractions;
import static org.mockito.Mockito.when;

/**
 * No DB, no Spring context — LiveStateStore/ViewportService/
 * AircraftRepository/AirportLookupService are mocked, and FlightController
 * is constructed directly. Covers /search's branching (airport takes over
 * from q entirely) and the airport-pattern matching FlightController now
 * does itself in Java (ported from FlightPositionRepository.searchByAirport's
 * SQL join — see that method's own javadoc). LiveStateStore's own SQL-free
 * in-memory reads (bbox/clustered/count/callsign search) are covered by
 * LiveStateStoreTest instead.
 */
@ExtendWith(MockitoExtension.class)
class FlightControllerTest {

    @Mock
    private LiveStateStore liveStateStore;
    @Mock
    private FlightPositionRepository positionRepository;
    @Mock
    private ViewportService viewportService;
    @Mock
    private AircraftEnrichmentService enrichmentService;
    @Mock
    private AirportRepository airportRepository;
    @Mock
    private LastSeenAirport lastSeenAirport;
    @Mock
    private LiveAircraftInfo aircraftInfo;
    @Mock
    private FlightPhases flightPhases;
    private Clock clock = Clock.systemUTC();
    private final ConfirmationStore confirmationStore = new ConfirmationStore(120, 100);

    private FlightController controller() {
        return new FlightController(liveStateStore, positionRepository, viewportService, confirmationStore,
                new LiveFlightSearch(liveStateStore, enrichmentService, airportRepository, aircraftInfo, flightStates()),
                flightStates(), flightPhases);
    }

    private FlightStates flightStates() {
        return new FlightStates(liveStateStore, enrichmentService, lastSeenAirport, clock);
    }

    // LiveAircraft has no public constructor test helper of its own (it's a
    // plain record) — this just fills every field with an innocuous default
    // except the ones a given test cares about.
    private static LiveAircraft live(String icao24, String callsign) {
        Instant now = Instant.now();
        return new LiveAircraft(1L, icao24, callsign, now, 59.0, 18.0,
                null, null, null, null, false, "opensky", null, null, null, null, null);
    }

    private static Route route(String origin, String originName, String destination, String destinationName) {
        return new Route(origin, originName, null, null, destination, destinationName, null, null);
    }

    @Test
    void airportNonBlank_matchesCityViaReferenceTableCodes_ignoringQEvenIfPresent() {
        // "Kalmar" is a municipality, not in the route itself: the airport
        // table resolves it to ESMQ, and the flight's route ends there.
        when(airportRepository.findIcaoCodesMatching("kalmar")).thenReturn(Set.of("ESMQ"));
        when(liveStateStore.liveAircraft(any(), any()))
                .thenReturn(List.of(live("abc123", "BRX101"), live("def456", "SAS100")));
        when(enrichmentService.knownRoute("abc123", "BRX101"))
                .thenReturn(Optional.of(route("ESSB", "Stockholm Bromma Airport", "ESMQ", "Kalmar Airport")));
        when(enrichmentService.knownRoute("def456", "SAS100"))
                .thenReturn(Optional.of(route("ESSA", "Stockholm Arlanda", "EGLL", "London Heathrow")));

        List<LiveFlight> result = controller().search("SAS123", "Kalmar");

        assertThat(result).extracting(f -> f.position().icao24()).containsExactly("abc123");
    }


    @Test
    void airportExactIataCode_matchesOnlyThatAirport_notASubstringHitOnNames() {
        // "ARN" is 3 letters — isExactCode → icaoCodeForExactIataOrIcao("ARN")
        // returns "ESSA" → match only that ICAO code, no name substring.
        // A flight to Barnstable (named "Barnstable Municipal Airport")
        // must NOT match even though "arn" is a substring of its name.
        when(airportRepository.icaoCodeForExactIataOrIcao("ARN")).thenReturn(Optional.of("ESSA"));
        when(liveStateStore.liveAircraft(any(), any()))
                .thenReturn(List.of(live("abc123", "BRX101"), live("def456", "AAL100")));
        when(enrichmentService.knownRoute("abc123", "BRX101"))
                .thenReturn(Optional.of(route("ESSB", null, "ESSA", "Stockholm Arlanda")));
        when(enrichmentService.knownRoute("def456", "AAL100"))
                .thenReturn(Optional.of(route("KHYA", null, "KMIA", "Barnstable Municipal Airport")));

        List<LiveFlight> result = controller().search(null, "ARN");

        assertThat(result).extracting(f -> f.position().icao24()).containsExactly("abc123");
        verify(airportRepository, never()).findIcaoCodesMatching(any());
    }

    @Test
    void airportExactIcaoCode_matchesOnlyThatAirport() {
        // "essa" is 4 alphanumeric chars — isExactCode → treated like ARN above.
        when(airportRepository.icaoCodeForExactIataOrIcao("essa")).thenReturn(Optional.of("ESSA"));
        when(liveStateStore.liveAircraft(any(), any()))
                .thenReturn(List.of(live("abc123", "BRX101"), live("def456", "SAS100")));
        when(enrichmentService.knownRoute("abc123", "BRX101"))
                .thenReturn(Optional.of(route("ESSB", null, "ESSA", "Stockholm Arlanda")));
        when(enrichmentService.knownRoute("def456", "SAS100"))
                .thenReturn(Optional.of(route("ESSA", "Stockholm Arlanda", "EGLL", "London Heathrow")));

        List<LiveFlight> result = controller().search(null, "essa");

        assertThat(result).extracting(f -> f.position().icao24()).containsExactly("abc123", "def456");
        verify(airportRepository, never()).findIcaoCodesMatching(any());
    }

    @Test
    void airportNonExistentIataCode_fallsBackToSubstringSearch() {
        // "XQZ" is 3 letters so isExactCode is true, but no airport holds it →
        // icaoCodeForExactIataOrIcao returns empty → falls through to substring.
        when(airportRepository.icaoCodeForExactIataOrIcao("XQZ")).thenReturn(Optional.empty());
        when(airportRepository.findIcaoCodesMatching("xqz")).thenReturn(Set.of("KXQZ"));
        when(liveStateStore.liveAircraft(any(), any())).thenReturn(List.of(live("abc123", "SAS100")));
        when(enrichmentService.knownRoute("abc123", "SAS100"))
                .thenReturn(Optional.of(route("KXQZ", "Xqz Airport", "ESSA", null)));

        List<LiveFlight> result = controller().search(null, "XQZ");

        assertThat(result).extracting(f -> f.position().icao24()).containsExactly("abc123");
        verify(airportRepository).findIcaoCodesMatching("xqz");
    }

    @Test
    void airportNonBlank_matchesRouteNameEvenWithoutAReferenceTableHit() {
        when(airportRepository.findIcaoCodesMatching("arlanda")).thenReturn(Set.of());
        when(liveStateStore.liveAircraft(any(), any())).thenReturn(List.of(live("abc123", "SAS100")));
        when(enrichmentService.knownRoute("abc123", "SAS100"))
                .thenReturn(Optional.of(route("ESSA", "Stockholm Arlanda", "EGLL", null)));

        List<LiveFlight> result = controller().search(null, "Arlanda");

        assertThat(result).extracting(f -> f.position().icao24()).containsExactly("abc123");
    }

    @Test
    void airportNonBlank_aircraftWithNoKnownRoute_isNotMatched() {
        when(airportRepository.findIcaoCodesMatching("narita")).thenReturn(Set.of("RJAA"));
        when(liveStateStore.liveAircraft(any(), any())).thenReturn(List.of(live("abc123", "SAS100"), live("def456", "N123AB")));
        when(enrichmentService.knownRoute("abc123", "SAS100"))
                .thenReturn(Optional.of(route("ESSA", "Stockholm Arlanda", "EGLL", "London Heathrow")));
        when(enrichmentService.knownRoute("def456", "N123AB")).thenReturn(Optional.empty());

        List<LiveFlight> result = controller().search(null, "Narita");

        assertThat(result).isEmpty();
    }

    @Test
    void airportBlank_fallsBackToTextSearchWithTrimmedQ() {
        when(liveStateStore.liveAircraft(any(), any())).thenReturn(List.of(live("abc123", "SAS100"), live("def456", "BAW1")));

        assertThat(controller().search("  SAS  ", "  ")).extracting(f -> f.position().icao24()).containsExactly("abc123");
        verifyNoInteractions(airportRepository);
    }

    @Test
    void results_carryTheKnownRoute_withIataCodesAndMissingNamesFromTheAirportTable() throws Exception {
        when(liveStateStore.liveAircraft(any(), any())).thenReturn(List.of(live("def456", "SAS200"), live("abc123", "SAS100")));
        when(aircraftInfo.of(any())).thenReturn(Map.of("abc123", new AircraftInfo("Airbus A320 251N", "SE-ROA", "An owner")));
        when(enrichmentService.knownRoute("abc123", "SAS100"))
                .thenReturn(Optional.of(route("ESSA", "Stockholm Arlanda", "EGLL", null)));
        when(enrichmentService.knownRoute("def456", "SAS200")).thenReturn(Optional.empty());
        when(airportRepository.findById("ESSA")).thenReturn(Optional.of(airport("ESSA", "ARN", "Table name")));
        when(airportRepository.findById("EGLL")).thenReturn(Optional.of(airport("EGLL", "LHR", "London Heathrow")));

        ObjectMapper mapper = JsonMapper.builder().build();
        JsonNode json = mapper.readTree(mapper.writeValueAsString(controller().search("SAS", null)));

        JsonNode known = json.get(0);
        assertThat(known.get("icao24").asString()).isEqualTo("abc123"); // the position's fields stay at the top level
        assertThat(known.get("latitude").asDouble()).isEqualTo(59.0);
        assertThat(known.has("position")).isFalse();
        assertThat(known.get("originAirport").asString()).isEqualTo("ESSA");
        assertThat(known.get("originAirportIata").asString()).isEqualTo("ARN");
        assertThat(known.get("originAirportName").asString()).isEqualTo("Stockholm Arlanda");
        assertThat(known.get("destinationAirportIata").asString()).isEqualTo("LHR");
        assertThat(known.get("destinationAirportName").asString()).isEqualTo("London Heathrow");
        assertThat(json.get(1).get("icao24").asString()).isEqualTo("def456");
        assertThat(json.get(1).get("originAirport").isNull()).isTrue();
        assertThat(known.get("registration").asString()).isEqualTo("SE-ROA");
        assertThat(known.get("model").asString()).isEqualTo("Airbus A320 251N");
        assertThat(known.get("operator").asString()).isEqualTo("SAS"); // who flies it, by its callsign, not who owns it
        assertThat(json.get(1).get("registration").isNull()).isTrue();
        verify(enrichmentService, never()).routeFor(any(), any(), any()); // that one calls out
    }

    private static Airport airport(String icao, String iata, String name) {
        return new Airport(icao, iata, name, null, null, null, null);
    }

    @Test
    void allBlank_returnsEmptyListWithoutCallingStore() {
        List<LiveFlight> result = controller().search(null, null);

        assertThat(result).isEmpty();
        verifyNoInteractions(liveStateStore);
    }

    @Test
    void qWithSpecialCharacters_passedThroughLiterally_noLikeEscapingNeeded() {
        // Now that this is a plain Java substring match rather than a SQL
        // LIKE pattern, a literal %/_/\\ needs no escaping — the exact
        // trimmed string is looked for.
        when(liveStateStore.liveAircraft(any(), any())).thenReturn(List.of(live("abc123", "SAS50"), live("def456", "X50%Y")));

        assertThat(controller().search("50%", null)).extracting(f -> f.position().icao24()).containsExactly("def456");
    }

    @Test
    void liveOverview_clampsLimitAndPerCell_andUsesTheActiveTrafficWindow() {
        when(liveStateStore.overview(any(), any()))
                .thenReturn(new LiveOverview(List.of(), List.of()));

        controller().liveOverview(new BboxParams(-90, 90, -180, 180), new OverviewParams(2.0, 99_999, 99, false));
        verify(liveStateStore).overview(any(), eq(new PlaneAllowance(2.0, 2000, 20))); // capped

        controller().liveOverview(new BboxParams(-90, 90, -180, 180), new OverviewParams(2.0, -5, 0, false));
        verify(liveStateStore).overview(any(), eq(new PlaneAllowance(2.0, 0, 1))); // floored
    }

    @Test
    void liveOverview_declutterAsksForTheClusterFreeVariant_clampedAndFlooredLikeTheOther() {
        when(liveStateStore.discovered(any(), anyDouble(), anyInt()))
                .thenReturn(new LiveOverview(List.of(), List.of()));

        controller().liveOverview(new BboxParams(-90, 90, -180, 180), new OverviewParams(0.01, 99_999, 6, true));
        verify(liveStateStore).discovered(any(), eq(0.5), eq(2000)); // cell floored, planes capped

        controller().liveOverview(new BboxParams(-90, 90, -180, 180), new OverviewParams(999, -5, 6, true));
        verify(liveStateStore).discovered(any(), eq(40.0), eq(0));
        verify(liveStateStore, never()).overview(any(), any());
    }

    @Test
    void liveOverview_neverTouchesTheReportedViewport() {
        when(liveStateStore.overview(any(), any()))
                .thenReturn(new LiveOverview(List.of(), List.of()));

        controller().liveOverview(new BboxParams(-90, 90, -180, 180), new OverviewParams(2.0, 200, 3, false));

        // A world-sized bbox must not become "the current viewport" (hot poll / broadcaster).
        verifyNoInteractions(viewportService);
    }

    @Test
    void liveCount_activeAsksForTheActiveTrafficWindowOnly() {
        when(liveStateStore.countActive(any())).thenReturn(7L);
        when(liveStateStore.countLive(any(), any(), any())).thenReturn(70L);

        assertThat(controller().liveCount(true)).isEqualTo(7L);
        assertThat(controller().liveCount(false)).isEqualTo(70L);
    }

    @Test
    void liveOne_mixedCaseIcao24_isLookedUpLowerCase() {
        when(liveStateStore.get("4aab14")).thenReturn(Optional.of(live("4aab14", "SAS1")));

        assertThat(controller().liveOne("4AAB14").getStatusCode().value()).isEqualTo(200);
        verify(liveStateStore).get("4aab14");
    }

    @Test
    void aPlaneSilentForHours_leavesTheMap_butIsFoundWhereItWasLastHeardFrom_andIsBackWhenHeardAgain() {
        Instant heard = Instant.parse("2026-10-12T11:00:00Z");
        LiveStateStore store = new LiveStateStore(null, null, confirmationStore);
        store.upsert(new RawPositionReport("4ca123", "SAS123", heard, 59.60, 17.90, 9000.0, 230.0, 0.0, 0.0, false), "opensky");
        store.writeGapEstimate("4ca123", heard, gap(TrackState.COVERAGE_LOST));
        clock = Clock.fixed(heard.plus(Duration.ofMinutes(119)), ZoneOffset.UTC);
        FlightStates states = new FlightStates(store, enrichmentService, lastSeenAirport, clock);
        assertThat(onMap(store, states)).containsExactly(tuple("4ca123", 59.65));

        clock = Clock.fixed(heard.plus(Duration.ofMinutes(121)), ZoneOffset.UTC);
        states = new FlightStates(store, enrichmentService, lastSeenAirport, clock);
        assertThat(onMap(store, states)).isEmpty();
        assertThat(store.countLive(Instant.EPOCH, Instant.EPOCH, states::onMap)).isZero();
        LiveAircraft a = store.get("4ca123").orElseThrow();
        when(liveStateStore.get("4ca123")).thenReturn(Optional.of(a));
        when(liveStateStore.liveAircraft(any(), any())).thenReturn(List.of(a));
        assertThat(controller().liveOne("4ca123").getBody().position()).extracting(FlightPosition::latitude, FlightPosition::observedAt)
                .containsExactly(59.60, heard);
        assertThat(controller().search("SAS123", null)).singleElement().satisfies(f -> {
            assertThat(f.position().latitude()).isEqualTo(59.60);
            assertThat(f.flightStatus().state()).isEqualTo(FlightStatus.State.UNKNOWN);
        });
        TrackStatus status = controller().status("4ca123").getBody();
        assertThat(status.estimate()).isNull();
        assertThat(status.state()).isEqualTo(TrackState.COVERAGE_LOST);
        assertThat(status.landing().airportIcao()).isEqualTo("ESSA");

        store.upsert(new RawPositionReport("4ca123", "SAS123", heard.plus(Duration.ofMinutes(121)), 61.0, 17.90,
                9000.0, 230.0, 0.0, 0.0, false), "opensky");
        assertThat(onMap(store, states)).containsExactly(tuple("4ca123", 61.0));
    }

    private static List<Tuple> onMap(LiveStateStore store, FlightStates states) {
        return store.liveMarkers(Instant.EPOCH, Instant.EPOCH, null, states::onMap).stream()
                .map(m -> tuple(m.getIcao24(), m.getLatitude())).toList();
    }

    @Test
    void liveOne_carriesThePhaseOfTheReportItAnswersWith() throws Exception {
        LiveAircraft a = new LiveAircraft(1L, "4ca536", "SAS532", Instant.now(), 56.6, 8.2,
                11437.62, 256.3, 53.4, 0.0, false, "opensky", null, null, null, null, null);
        when(liveStateStore.get("4ca536")).thenReturn(Optional.of(a));
        when(flightPhases.of(any(FlightPosition.class))).thenReturn(Optional.of(FlightPhase.CRUISING));

        JsonNode json = new ObjectMapper().valueToTree(controller().liveOne("4ca536").getBody());

        assertThat(json.path("flightPhase").asText()).isEqualTo("CRUISING");
        assertThat(json.path("verticalRateMs").asDouble()).isZero();
        assertThat(json.path("icao24").asText()).isEqualTo("4ca536");
        assertThat(json.has("position")).isFalse();
    }

    // ---- GET /{icao24}/status

    private JsonNode statusJson(LiveAircraft a) throws Exception {
        when(liveStateStore.get(a.icao24())).thenReturn(Optional.of(a));
        ResponseEntity<TrackStatus> response = controller().status(a.icao24());
        assertThat(response.getStatusCode().value()).isEqualTo(200);
        ObjectMapper mapper = JsonMapper.builder().disable(DateTimeFeature.WRITE_DATES_AS_TIMESTAMPS).build();
        return mapper.readTree(mapper.writeValueAsString(response.getBody()));
    }

    private static LiveAircraft withGap(boolean onGround, GapEstimate gap) {
        Instant seen = Instant.parse("2026-10-12T11:00:00Z");
        return new LiveAircraft(1L, "4ca123", "SAS123", seen, 59.60, 17.90, null, null, null, null,
                onGround, "opensky", null, gap == null ? null : gap.estLat(), gap == null ? null : gap.estLon(),
                gap == null ? null : gap.at(), gap);
    }

    /** The named fields of {@code node}, each read with {@code read}, in order. */
    private static <T> List<T> values(JsonNode node, Function<JsonNode, T> read, String... fields) {
        return Arrays.stream(fields).map(node::get).map(read).toList();
    }

    private static GapEstimate gap(TrackState state) {
        Instant at = Instant.parse("2026-10-12T11:02:00Z");
        return new GapEstimate(state, 0.4, 0.85, 59.65, 17.93, 1800, at, "ESSA", "19R",
                Instant.parse("2026-10-12T11:03:10Z"), null, "physics-v1");
    }

    @Test
    void status_namesTheAirportTheLastReportWasAt() throws Exception {
        LiveAircraft a = withGap(false, null);
        when(lastSeenAirport.codeFor(a)).thenReturn("ARN");

        JsonNode json = statusJson(a);
        assertThat(json.get("lastSeenAirport").asText()).isEqualTo("ARN");
        assertThat(json.at("/flightStatus/airport").asText()).isEqualTo("ARN");
    }

    @Test
    void status_unknownAircraft_is404() {
        when(liveStateStore.get("000000")).thenReturn(Optional.empty());

        assertThat(controller().status("000000").getStatusCode().value()).isEqualTo(404);
    }

    @Test
    void status_live_hasTheContractKeys_andNullsWhereNotApplicable() throws Exception {
        JsonNode json = statusJson(withGap(false, null));

        assertThat(values(json, JsonNode::asText, "state", "source", "sourceKind", "lastSeenAt"))
                .containsExactly("LIVE", "adsb", "observed", "2026-10-12T11:00:00Z");
        assertThat(json.get("confidence").isNull()).isTrue();
        for (String k : List.of("estimate", "landing", "gate", "terminal", "confirmedAt", "lastSeenAirport")) {
            assertThat(json.has(k)).as(k).isTrue();
            assertThat(json.get(k).isNull()).as(k).isTrue();
        }
    }

    @Test
    void status_onGround_isObservedWithFullConfidence() throws Exception {
        JsonNode json = statusJson(withGap(true, null));

        assertThat(values(json, JsonNode::asText, "state", "sourceKind")).containsExactly("ON_GROUND", "observed");
        assertThat(json.get("confidence").asDouble()).isEqualTo(1.0);
        assertThat(values(json, JsonNode::isNull, "estimate", "landing")).containsExactly(true, true);
    }

    @Test
    void status_coverageLost_isInferredWithEstimateAndLanding() throws Exception {
        clock = Clock.fixed(Instant.parse("2026-10-12T11:03:00Z"), ZoneOffset.UTC);
        JsonNode json = statusJson(withGap(false, gap(TrackState.COVERAGE_LOST)));

        assertThat(values(json, JsonNode::asText, "state", "source", "sourceKind"))
                .containsExactly("COVERAGE_LOST", "physics", "inferred");
        assertThat(values(json, JsonNode::asDouble, "confidence", "lastSeenLat")).containsExactly(0.85, 59.60);
        assertThat(values(json.get("estimate"), JsonNode::asDouble, "lat", "radiusM", "landingProbability"))
                .containsExactly(59.65, 1800.0, 0.4);
        assertThat(values(json.get("landing"), JsonNode::asText, "airportIcao", "runway", "touchdownAt"))
                .containsExactly("ESSA", "19R", "2026-10-12T11:03:10Z");
    }

    @Test
    void status_landedInferred_isInferredAndKeepsTheLanding() throws Exception {
        clock = Clock.fixed(Instant.parse("2026-10-12T11:03:00Z"), ZoneOffset.UTC);
        JsonNode json = statusJson(withGap(false, gap(TrackState.LANDED_INFERRED)));

        assertThat(values(json, JsonNode::asText, "state", "sourceKind")).containsExactly("LANDED_INFERRED", "inferred");
        assertThat(json.get("estimate").isNull()).isFalse();
        assertThat(json.get("landing").get("touchdownAt").asText()).isEqualTo("2026-10-12T11:03:10Z");
    }

    @Test
    void status_providerConfirmation_isServedAsAtGate_withTheContractShape() throws Exception {
        LiveAircraft a = withGap(false, gap(TrackState.LANDED_INFERRED));
        Instant on = Instant.parse("2026-10-12T11:03:30Z");
        Instant in = Instant.parse("2026-10-12T11:11:30Z");
        confirmationStore.put(a.icao24(), new Confirmation("mock",
                new ArrivalInfo(null, null, on, in, "B14", "2", "ESSA"), in, a.observedAt()));

        JsonNode json = statusJson(a);

        assertThat(values(json, JsonNode::asText, "state", "source", "sourceKind", "gate", "terminal", "confirmedAt"))
                .containsExactly("AT_GATE", "mock", "confirmed", "B14", "2", "2026-10-12T11:11:30Z");
        assertThat(json.get("confidence").asDouble()).isEqualTo(1.0);
        assertThat(json.get("estimate").isNull()).isTrue();
        assertThat(values(json.get("landing"), JsonNode::asText, "airportIcao", "runway", "touchdownAt"))
                .containsExactly("ESSA", "19R", "2026-10-12T11:03:30Z");
    }
}
