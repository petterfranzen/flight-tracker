package com.flighttracker.controller;

import com.flighttracker.dto.AircraftDossier;
import com.flighttracker.model.Aircraft;
import com.flighttracker.model.FlightPosition;
import com.flighttracker.repository.AircraftRepository;
import com.flighttracker.repository.Airlines;
import com.flighttracker.repository.FlightPositionRepository;
import com.flighttracker.service.FlightPhaseClassifier.FlightPhase;
import com.flighttracker.service.FlightPhases;
import com.flighttracker.service.confirmation.ConfirmationStore;
import com.flighttracker.service.enrichment.AircraftDirectory;
import com.flighttracker.service.enrichment.AircraftEnrichmentService;
import com.flighttracker.service.enrichment.AircraftFiles;
import com.flighttracker.service.enrichment.AirportLookupService;
import com.flighttracker.service.live.LiveAircraft;
import com.flighttracker.service.live.LiveStateStore;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.extension.ExtendWith;
import org.mockito.Mock;
import org.mockito.junit.jupiter.MockitoExtension;

import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.time.ZoneOffset;
import java.util.Optional;

import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.Mockito.lenient;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;

/** No DB, no Spring context: AircraftController is constructed directly over mocks. */
@ExtendWith(MockitoExtension.class)
class AircraftControllerTest {

    private static final Instant NOW = Instant.parse("2026-12-30T15:00:00Z");

    @Mock
    private AircraftRepository aircraftRepository;
    @Mock
    private FlightPositionRepository positionRepository;
    @Mock
    private LiveStateStore liveStateStore;
    @Mock
    private AircraftEnrichmentService enrichmentService;
    @Mock
    private FlightPhases flightPhases;
    @Mock
    private AirportLookupService airportLookupService;
    private final ConfirmationStore confirmationStore = new ConfirmationStore(120, 100);

    private AircraftDirectory directory = new AircraftDirectory();

    private AircraftController controller() {
        return new AircraftController(aircraftRepository, positionRepository, liveStateStore,
                enrichmentService, airportLookupService, confirmationStore, flightPhases, directory, Clock.fixed(NOW, ZoneOffset.UTC));
    }

    @Test
    void get_mixedCaseIcao24_isLookedUpLowerCase() {
        when(aircraftRepository.findById("4aab14")).thenReturn(Optional.empty());

        assertThat(controller().get("4AAB14").getStatusCode().value()).isEqualTo(404);
        verify(aircraftRepository).findById("4aab14");
    }

    private static final Instant TAKEOFF = NOW.minus(Duration.ofHours(2));
    // Long enough without a report for a descending aircraft to be presumed landed.
    private static final Instant SILENT_SINCE = NOW.minus(Duration.ofHours(1));

    private AircraftDossier dossier(String callsign, double altitudeM, double earlierAltitudeM, FlightPhase shown) {
        FlightPosition last = new FlightPosition("4ca536", callsign, SILENT_SINCE, 59.6, 17.9, altitudeM, 90.0, 10.0,
                0.0, false, "opensky");
        when(aircraftRepository.findById("4ca536")).thenReturn(Optional.of(new Aircraft("4ca536", null, null, null,
                null, null, null, null, null, null, null, null, NOW, null, null, TAKEOFF, SILENT_SINCE)));
        when(positionRepository.findCurrentLegTakeoffTime("4ca536")).thenReturn(Optional.of(TAKEOFF));
        when(liveStateStore.findLatestPosition("4ca536")).thenReturn(Optional.of(last));
        when(liveStateStore.get("4ca536")).thenReturn(Optional.of(new LiveAircraft(1L, "4ca536", callsign,
                SILENT_SINCE, 59.6, 17.9, altitudeM, 90.0, 10.0, 0.0, false, "opensky", null, null, null, null, null)));
        when(positionRepository.findAltitudeAtOrBefore("4ca536", TAKEOFF, SILENT_SINCE.minus(Duration.ofMinutes(3))))
                .thenReturn(Optional.of(earlierAltitudeM));
        when(flightPhases.of(last)).thenReturn(Optional.of(shown));
        return controller().get("4ca536").getBody();
    }

    @Test
    void aLandingIsPresumedFromTheAltitudeTrendNotFromThePhaseShown() {
        AircraftDossier dossier = dossier("SAS532", 900.0, 1400.0, FlightPhase.LEVEL);

        assertThat(dossier.flightPhase()).isEqualTo("LEVEL");
        assertThat(dossier.flightMinutes()).isEqualTo(60); // stopped counting at the last report
        verify(enrichmentService).checkLandingIfNeeded("4ca536", SILENT_SINCE);
    }

    @Test
    void aShownDescentAloneDoesNotPresumeALanding() {
        AircraftDossier dossier = dossier("SAS532", 900.0, 900.0, FlightPhase.LANDING);

        assertThat(dossier.flightPhase()).isEqualTo("LANDING");
        assertThat(dossier.flightMinutes()).isEqualTo(120);
        verify(enrichmentService, never()).checkLandingIfNeeded(any(), any());
    }

    @Test
    void anAircraftTheRegisterDoesNotKnowShowsItsCallsignsAirline() {
        assertThat(dossier("SAS532", 11000.0, 11000.0, FlightPhase.CRUISING).operator())
                .isEqualTo(Airlines.nameOf("SAS").orElseThrow());
    }

    private Aircraft neverLookedUp(String callsign) {
        Aircraft stored = new Aircraft("4ca536", null, null, null,
                null, null, null, null, null, null, null, null, null, null, null, TAKEOFF, NOW);
        when(aircraftRepository.findById("4ca536")).thenReturn(Optional.of(stored));
        lenient().when(liveStateStore.findLatestCallsign("4ca536")).thenReturn(Optional.ofNullable(callsign));
        return stored;
    }

    @Test
    void typeAndRegistrationComeFromTheAircraftFileWithoutALookup() {
        directory = AircraftFiles.directory("4CA536|EI-SCI|A20N");
        neverLookedUp("RYR1AB");

        AircraftDossier dossier = controller().get("4ca536").getBody();

        assertThat(dossier.model()).isEqualTo("Airbus A320neo");
        assertThat(dossier.registration()).isEqualTo("EI-SCI");
        verify(enrichmentService, never()).enrichSynchronously(any());
    }

    @Test
    void anAircraftWhoseCallsignNamesNoAirlineIsLookedUpForItsOperator() {
        directory = AircraftFiles.directory("4CA536|EI-SCI|A20N");
        neverLookedUp("EISCI");
        controller().get("4ca536");
        verify(enrichmentService).enrichSynchronously("4ca536");
    }

    @Test
    void anAircraftTheFileDoesNotKnowIsLookedUp() {
        neverLookedUp("RYR1AB");
        controller().get("4ca536");
        verify(enrichmentService).enrichSynchronously("4ca536");
    }
}
