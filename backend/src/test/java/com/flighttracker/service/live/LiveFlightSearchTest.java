package com.flighttracker.service.live;

import com.flighttracker.dto.LiveFlight;
import com.flighttracker.repository.AirportRepository;
import com.flighttracker.service.enrichment.AircraftEnrichmentService;
import com.flighttracker.service.enrichment.AircraftInfo;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;

import java.time.Instant;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.Optional;

import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;

/** What a text in the search box finds among the live planes, and in which order. */
class LiveFlightSearchTest {

    private static final Instant T = Instant.parse("2026-12-29T12:00:00Z");

    private final LiveStateStore store = mock(LiveStateStore.class);
    private final AircraftEnrichmentService enrichment = mock(AircraftEnrichmentService.class);
    private final LiveAircraftInfo aircraftInfo = mock(LiveAircraftInfo.class);
    private final List<LiveAircraft> live = new ArrayList<>();
    private final Map<String, AircraftInfo> info = new HashMap<>();
    private final FlightStates flightStates = mock(FlightStates.class);
    private final LiveFlightSearch search =
            new LiveFlightSearch(store, enrichment, mock(AirportRepository.class), aircraftInfo, flightStates);

    @BeforeEach
    void setUp() {
        when(store.liveAircraft(any(), any())).thenReturn(live);
        when(aircraftInfo.of(any())).thenReturn(info);
        when(enrichment.knownRoute(any(), any())).thenReturn(Optional.empty());
        when(flightStates.positionOf(any())).thenAnswer(call -> LiveStateStore.toFlightPosition(call.getArgument(0)));
        plane("SAS1", "Airbus A320 251N", "SE-ROA", "Scandinavian Airlines Connect");
        plane("UAE160", "Airbus A380 861", "A6-EUV", "Emirates Airline");
        plane("ASA380", "Boeing 737 990ER", "N423AS", "Alaska Airlines");
        plane("AEE800", null, null, null);
        plane("BAW784", null, null, null);
        plane("SHT78A", null, null, null);
        plane("ETH715", "Boeing 787-9 Dreamliner", "ET-AUP", "Ethiopian Airlines");
        plane("DELTAX", null, "D-ELAB", null);
        plane("DAL12", null, null, null);
        plane("N17K", "Cessna 172S", "N17K", "United Flying Club");
        plane("UAL747", null, null, null);
        plane("CLX8", "Boeing 747 4R7F", "LX-SCV", "Cargolux");
    }

    @Test
    void aType_thenTheFlightNumbersAndCallsignsItCouldAlsoBe() {
        assertThat(found("A380")).containsExactly("UAE160", "AEE800", "ASA380");
        assertThat(found("747")).containsExactly("CLX8", "UAL747");
        assertThat(found("Dreamliner")).containsExactly("ETH715");
    }

    @Test
    void theFlightThatWasTypedComesFirst_howeverManyPlanesOfThatTypeThereAre() {
        for (int i = 10; i < 20; i++) {
            plane("DLH" + i, "Airbus A320 214", null, null);
            plane("QFA" + i, "Airbus A380 842", null, null);
            plane("SHT" + i, null, null, null);
        }
        plane("AEE20", null, null, null);
        plane("AEE80", null, null, null);
        plane("SHT1", null, null, null);
        plane("BAW1", null, null, null);
        assertThat(found("A320")).hasSize(LiveFlightSearch.RESULT_LIMIT).startsWith("AEE20", "DLH10");
        assertThat(found("A380")).hasSize(LiveFlightSearch.RESULT_LIMIT).startsWith("AEE80", "QFA10");
        assertThat(found("BA1")).startsWith("BAW1", "SHT1", "SHT10");
        assertThat(found("SHT1")).startsWith("SHT1", "SHT10");
    }

    @Test
    void anAirline_byItsCallsigns_orByWhoOperatesThePlane() {
        assertThat(found("Emirates")).containsExactly("UAE160");
        assertThat(found("british air")).containsExactly("BAW784", "SHT78A");
        assertThat(found("united")).containsExactly("N17K", "UAL747"); // the flying club's plane is United too
        assertThat(found("Del")).containsExactly("DELTAX", "DAL12");
    }

    @Test
    void aRegistration_withOrWithoutItsHyphen_wholeOrStarted() {
        assertThat(found("SE-ROA")).containsExactly("SAS1");
        assertThat(found("seroa")).containsExactly("SAS1");
        assertThat(found("SE-R")).containsExactly("SAS1");
        assertThat(found("A6E")).containsExactly("UAE160");
        assertThat(found("roa")).isEmpty();
    }

    @Test
    void aFlightNumber_whileItIsTyped_underEveryCallsignOfTheAirline() {
        assertThat(found("BA78")).containsExactly("BAW784", "SHT78A");
        assertThat(found("BA784")).containsExactly("BAW784");
        assertThat(found("ba 0784")).containsExactly("BAW784");
        assertThat(found("BA999")).isEmpty();
    }

    @Test
    void aFlightWhoseCallsignIsPaddedWithZeros_isFoundHoweverItIsWritten() {
        plane("IBE0265", null, null, null);
        for (String text : List.of("IB265", "IBE265", "IBE0265", "ib 0265", "IB26", "IBE26", "IBE02")) {
            assertThat(found(text)).as(text).containsExactly("IBE0265");
        }
        plane("IBE265", null, null, null);
        plane("IBE2650", null, null, null);
        assertThat(found("IBE265")).containsExactly("IBE265", "IBE0265", "IBE2650");
        assertThat(found("IBE0265")).containsExactly("IBE0265", "IBE265");
        plane("IBE05SA", null, null, null);
        assertThat(found("IBE5SA")).containsExactly("IBE05SA");
    }

    @Test
    void aCallsign_fromItsStart_thenFromAnywhere_atMostEight() {
        plane("SAS22", null, null, null);
        assertThat(found("sas")).containsExactly("SAS1", "SAS22");
        assertThat(found("AS")).containsExactly("ASA380", "SAS1", "SAS22");
        for (int i = 100; i < 120; i++) plane("RYR" + i, null, null, null);
        assertThat(found("RYR")).hasSize(LiveFlightSearch.RESULT_LIMIT).startsWith("RYR100", "RYR101");
    }

    @Test
    void aPlaneWithoutACallsignIsStillFoundByWhatItIs() {
        plane(null, "Airbus A380 842", "9V-SKU", null);
        assertThat(found("9V-SKU")).containsExactly((String) null);
        assertThat(found("A380")).startsWith("UAE160", null);
    }

    @Test
    void saysWhatThePlaneIs_theAirlineByItsCallsign_andCallsNobody() {
        LiveFlight emirates = search.byText("UAE160", T, T).getFirst();
        assertThat(emirates.registration()).isEqualTo("A6-EUV");
        assertThat(emirates.model()).isEqualTo("Airbus A380 861");
        assertThat(emirates.operator()).isEqualTo("Emirates");
        assertThat(search.byText("N17K", T, T).getFirst().operator()).isEqualTo("United Flying Club");
        verify(enrichment, never()).routeFor(any(), any(), any());
    }

    @Test
    void aTypeIsAlsoFoundByItsIcaoCode() {
        plane("N1GV", "Gulfstream V", "N1GV", null);
        plane("DLH1", "Airbus A320-214", "D-AIAA", null);
        info.replaceAll((icao24, i) -> "N1GV".equals(i.registration()) ? new AircraftInfo(i.model(), i.registration(), null, "GLF5") : i);

        assertThat(found("glf5")).containsExactly("N1GV");
        assertThat(found("GLF")).isEmpty();
    }

    private List<String> found(String text) {
        return search.byText(text, T, T).stream().map(f -> f.position().callsign()).toList();
    }

    private void plane(String callsign, String model, String registration, String operator) {
        String icao24 = "abc%03d".formatted(live.size());
        live.add(new LiveAircraft(1L, icao24, callsign, T, 59.0, 18.0, null, null, null, null, false, "opensky",
                null, null, null, null, null));
        if (model != null || registration != null) info.put(icao24, new AircraftInfo(model, registration, operator));
    }
}
