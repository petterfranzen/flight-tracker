package com.flighttracker.service;

import com.flighttracker.dto.Bounds;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.ValueSource;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.within;

class ViewportServiceTest {

    private static Bounds feedAreaFor(Bounds view) {
        ViewportService viewport = new ViewportService();
        viewport.report(view);
        return viewport.feedArea();
    }

    /** What OpenSky charges for a box of this area. */
    private static int credits(Bounds b) {
        double area = b.areaSqDeg();
        return area <= 25 ? 1 : area <= 100 ? 2 : area <= 400 ? 3 : 4;
    }

    @Test
    void theFeedAreaIsTheViewPlusTenKilometres() {
        Bounds area = feedAreaFor(new Bounds(58, 60, 15, 20));
        assertThat(area.latMax()).isCloseTo(60.0898, within(0.001));
        assertThat(area.latMin()).isCloseTo(57.9102, within(0.001));
        assertThat(area.lonMax()).isCloseTo(20.1797, within(0.001)); // a degree of longitude is half as long at 60 N
        assertThat(area.lonMin()).isCloseTo(14.8203, within(0.001));
    }

    /** Square views at the equator, from street level to a continent, both sides of every tier limit. */
    @ParameterizedTest
    @ValueSource(doubles = {0.02, 0.5, 4.8, 4.9, 5, 5.1, 9.8, 9.9, 10, 10.1, 19.8, 19.9, 20, 20.1, 60, 100})
    void theBandNeverMakesAPollCostMore(double side) {
        Bounds view = new Bounds(-side / 2, side / 2, 0, side);
        assertThat(credits(feedAreaFor(view))).isEqualTo(credits(view));
    }

    @Test
    void theFeedAreaStaysOnTheGlobe() {
        assertThat(feedAreaFor(new Bounds(89.5, 90, 170, 180)).isInRange()).isTrue();
        assertThat(feedAreaFor(new Bounds(-90, -89.5, -180, -170)).isInRange()).isTrue();
    }
}
