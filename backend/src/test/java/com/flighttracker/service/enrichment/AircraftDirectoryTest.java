package com.flighttracker.service.enrichment;

import org.junit.jupiter.api.Test;

import java.time.Clock;

import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.verifyNoMoreInteractions;
import static org.mockito.Mockito.when;

class AircraftDirectoryTest {

    private static final AircraftInfo SAVED = new AircraftInfo("Airbus A320 214", "EI-OLD", "Ryanair");
    private final AircraftDirectory directory = AircraftFiles.directory("4CA536|EI-SCI|A20N", "4CA537|EI-SCJ|");

    @Test
    void theFileComesFirst_andWhatAdsbdbAnsweredFillsTheGaps() {
        assertThat(directory.complete("4ca536", null)).isEqualTo(new AircraftInfo("Airbus A320neo", "EI-SCI", null, "A20N"));
        assertThat(directory.complete("4ca536", SAVED)).isEqualTo(new AircraftInfo("Airbus A320neo", "EI-SCI", "Ryanair", "A20N"));
        assertThat(directory.complete("4ca537", SAVED)).isEqualTo(new AircraftInfo("Airbus A320 214", "EI-SCJ", "Ryanair", null));
        assertThat(directory.complete("4ca538", SAVED)).isEqualTo(SAVED);
        assertThat(directory.complete("4ca538", null)).isEqualTo(new AircraftInfo(null, null, null));
    }

    @Test
    void anAircraftWithoutATypeIsNotFullyKnown() {
        assertThat(directory.knows("4ca536")).isTrue();
        assertThat(directory.knows("4ca537")).isFalse();
        assertThat(directory.knows("4ca538")).isFalse();
        assertThat(new AircraftDirectory().knows("4ca536")).isFalse();
    }

    @Test
    void adsbdbIsOnlyAskedAboutNewAircraftTheFileDoesNotKnow() {
        AdsbdbClient adsbdb = mock(AdsbdbClient.class);
        when(adsbdb.lookupAircraft("4ca538")).thenReturn(AdsbdbClient.AircraftLookup.of(AdsbdbClient.LookupStatus.FAILED));
        AircraftEnrichmentService service = new AircraftEnrichmentService(null, adsbdb, null, null, null, directory, mock(Clock.class));

        service.enrichNewAircraft("4ca536");
        service.enrichNewAircraft("4ca538");

        verify(adsbdb).lookupAircraft("4ca538");
        verifyNoMoreInteractions(adsbdb);
    }
}
