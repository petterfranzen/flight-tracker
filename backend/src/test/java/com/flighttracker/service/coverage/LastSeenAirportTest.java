package com.flighttracker.service.coverage;

import com.flighttracker.repository.AirportRepository;
import com.flighttracker.service.enrichment.AirportLookupService;
import com.flighttracker.service.live.LiveAircraft;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;

import java.time.Instant;
import java.util.List;
import java.util.Optional;

import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.when;

class LastSeenAirportTest {

    private final RunwayIndex runways = new RunwayIndex();
    private final AirportRepository airports = mock(AirportRepository.class);
    private final LastSeenAirport lastSeen = new LastSeenAirport(runways, new AirportLookupService(airports));

    @BeforeEach
    void setUp() {
        when(airports.findById(any())).thenReturn(Optional.empty());
        runways.replace(List.of(
                new Runway("ESSA", "19R", 59.66, 17.92, 186, 40.0, 3300),
                new Runway("LPAZ", "18", 36.97, -25.17, 180, null, 3000)));
    }

    @Test
    void namesTheAirportForAPlaneOnTheGroundOrLowOverIt() {
        assertThat(lastSeen.codeFor(aircraft(59.65, 17.93, null, true))).isEqualTo("ESSA");
        assertThat(lastSeen.codeFor(aircraft(59.65, 17.93, 300.0, false))).isEqualTo("ESSA");
        assertThat(lastSeen.codeFor(aircraft(36.97, -25.17, 300.0, false))).isEqualTo("LPAZ");
    }

    @Test
    void namesNoneForAPlaneHighOverItFarFromItOrOfUnknownHeight() {
        assertThat(lastSeen.codeFor(aircraft(59.65, 17.93, 9_000.0, false))).isNull();
        assertThat(lastSeen.codeFor(aircraft(59.65, 17.93, null, false))).isNull();
        assertThat(lastSeen.codeFor(aircraft(59.0, 17.93, null, true))).isNull();
    }

    private static LiveAircraft aircraft(double lat, double lon, Double altitudeM, boolean onGround) {
        return new LiveAircraft(1L, "4ca123", "SAS1", Instant.now(), lat, lon,
                altitudeM, null, null, null, onGround, "test", null, null, null, null, null);
    }
}
