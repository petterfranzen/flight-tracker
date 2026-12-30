package com.flighttracker.service;

import org.junit.jupiter.api.Test;

import static com.flighttracker.service.FlightPhaseClassifier.FlightPhase.*;
import static com.flighttracker.service.FlightPhaseClassifier.classify;
import static com.flighttracker.service.FlightPhaseClassifier.shown;
import static org.assertj.core.api.Assertions.assertThat;

class FlightPhaseClassifierTest {

    @Test
    void onGroundFlag_isAuthoritative() {
        assertThat(classify(true, 4000.0, 100.0)).isEqualTo(ON_GROUND);
    }

    @Test
    void nullAltitude_readsAsLanded_notLevel() {
        assertThat(classify(false, null, 2000.0)).isEqualTo(ON_GROUND);
    }

    @Test
    void zeroAltitude_readsAsLanded() {
        assertThat(classify(false, 0.0, 500.0)).isEqualTo(ON_GROUND);
    }

    @Test
    void negativeAltitude_readsAsLanded() {
        assertThat(classify(false, -10.0, 500.0)).isEqualTo(ON_GROUND);
    }

    @Test
    void nullAltitude_withNoEarlierReference_stillReadsAsLanded() {
        assertThat(classify(false, null, null)).isEqualTo(ON_GROUND);
    }

    @Test
    void positiveAltitude_withNoEarlierReference_readsAsLevel() {
        assertThat(classify(false, 3000.0, null)).isEqualTo(LEVEL);
    }

    @Test
    void smallAltitudeChange_readsAsLevel() {
        assertThat(classify(false, 3050.0, 3000.0)).isEqualTo(LEVEL);
    }

    @Test
    void climbingAboveLowThreshold_readsAsClimbing() {
        assertThat(classify(false, 3000.0, 2000.0)).isEqualTo(CLIMBING);
    }

    @Test
    void climbingBelowLowThreshold_readsAsTakingOff() {
        assertThat(classify(false, 1000.0, 200.0)).isEqualTo(TAKING_OFF);
    }

    @Test
    void descendingAboveLowThreshold_readsAsDescending() {
        assertThat(classify(false, 3000.0, 4000.0)).isEqualTo(DESCENDING);
    }

    @Test
    void descendingBelowLowThreshold_readsAsLanding() {
        assertThat(classify(false, 1000.0, 1800.0)).isEqualTo(LANDING);
    }

    @Test
    void shown_aClearRateDecidesWhateverTheAltitudeDidBefore() {
        assertThat(shown(false, 5000.0, 2.5, 6000.0)).isEqualTo(CLIMBING);
        assertThat(shown(false, 5000.0, -2.5, 4000.0)).isEqualTo(DESCENDING);
        assertThat(shown(false, 900.0, 2.5, null)).isEqualTo(TAKING_OFF);
        assertThat(shown(false, 900.0, -2.5, null)).isEqualTo(LANDING);
    }

    @Test
    void shown_aRateNearZeroIsLevelWhateverTheAltitudeDidBefore() {
        assertThat(shown(false, 11437.62, 0.0, 10843.26)).isEqualTo(LEVEL);
        assertThat(shown(false, 5000.0, 0.5, 4000.0)).isEqualTo(LEVEL);
        assertThat(shown(false, 5000.0, -0.5, 6000.0)).isEqualTo(LEVEL);
    }

    @Test
    void shown_aRateInBetweenNeedsTheAltitudeToAgree() {
        assertThat(shown(false, 5000.0, 1.5, 4800.0)).isEqualTo(CLIMBING);
        assertThat(shown(false, 5000.0, -1.5, 5200.0)).isEqualTo(DESCENDING);
        assertThat(shown(false, 5000.0, 1.5, 4950.0)).isEqualTo(LEVEL);
        assertThat(shown(false, 5000.0, 1.5, 5200.0)).isEqualTo(LEVEL);
        assertThat(shown(false, 5000.0, 1.5, null)).isEqualTo(LEVEL);
    }

    @Test
    void shown_withoutARateTheAltitudeTrendDecides() {
        assertThat(shown(false, 5000.0, null, 4000.0)).isEqualTo(CLIMBING);
        assertThat(shown(false, 5000.0, null, null)).isEqualTo(LEVEL);
    }

    @Test
    void shown_onTheGroundIsOnGroundWhateverTheRate() {
        assertThat(shown(true, 100.0, -3.0, 900.0)).isEqualTo(ON_GROUND);
        assertThat(shown(true, null, 6.2, null)).isEqualTo(ON_GROUND);
    }

    @Test
    void shown_inTheAirAtOrBelowZeroMetresGoesByTheRateAndTheTrend() {
        for (double altitude : new double[]{0, -15}) {
            assertThat(shown(false, altitude, 8.0, null)).isEqualTo(TAKING_OFF);
            assertThat(shown(false, altitude, -3.0, 900.0)).isEqualTo(LANDING);
            assertThat(shown(false, altitude, 0.0, 900.0)).isEqualTo(LEVEL);
            assertThat(shown(false, altitude, -1.5, 200.0)).isEqualTo(LANDING);
            assertThat(shown(false, altitude, null, 200.0)).isEqualTo(LANDING);
            assertThat(shown(false, altitude, null, null)).isEqualTo(LEVEL);
        }
    }

    @Test
    void shown_inTheAirWithoutAnAltitudeGoesByTheRate() {
        assertThat(shown(false, null, 6.2, 900.0)).isEqualTo(CLIMBING);
        assertThat(shown(false, null, -6.2, null)).isEqualTo(DESCENDING);
        assertThat(shown(false, null, 1.5, 900.0)).isEqualTo(LEVEL);
        assertThat(shown(false, null, 0.0, 900.0)).isEqualTo(LEVEL);
    }

    @Test
    void shown_inTheAirWithNothingToGoByHasNoPhase() {
        assertThat(shown(false, null, null, 900.0)).isNull();
    }
}
