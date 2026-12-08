package com.flighttracker.service.schedule;

import org.junit.jupiter.api.Test;

import com.flighttracker.service.confirmation.AeroDataBoxJson;

import java.io.IOException;
import java.io.InputStream;
import java.nio.charset.StandardCharsets;
import java.time.Instant;
import java.util.List;
import java.util.Optional;
import java.util.Set;

import static org.assertj.core.api.Assertions.assertThat;

/** The response mapping, against recorded AeroDataBox fixtures; no HTTP and no clock. */
class FlightDetailsMappingTest {

    static final Instant FETCHED_AT = Instant.parse("2026-12-06T08:00:00Z");

    static String fixture(String name) throws IOException {
        try (InputStream in = FlightDetailsMappingTest.class.getResourceAsStream("/aerodatabox/" + name)) {
            assertThat(in).as("fixture %s", name).isNotNull();
            return new String(in.readAllBytes(), StandardCharsets.UTF_8);
        }
    }

    static Optional<FlightDetails> map(String name) throws IOException {
        return FlightDetailsMapper.map(fixture(name), List.of(), FETCHED_AT);
    }

    @Test
    void mapsBothEndsOfANormalFlight() throws IOException {
        FlightDetails d = map("details-normal.json").orElseThrow();

        assertThat(d.departure().iata()).isEqualTo("STN");
        assertThat(d.departure().airportName()).isEqualTo("London Stansted");
        assertThat(d.departure().terminal()).isEqualTo("1");
        assertThat(d.departure().gate()).isEqualTo("12");
        assertThat(d.departure().scheduled()).isEqualTo(Instant.parse("2026-12-06T10:05:00Z"));
        assertThat(d.departure().revised()).isEqualTo(Instant.parse("2026-12-06T10:20:00Z"));
        assertThat(d.departure().actual()).isEqualTo(Instant.parse("2026-12-06T10:24:00Z"));

        assertThat(d.arrival().iata()).isEqualTo("ARN");
        assertThat(d.arrival().airportName()).isEqualTo("Stockholm Arlanda");
        assertThat(d.arrival().terminal()).isEqualTo("5");
        assertThat(d.arrival().gate()).isEqualTo("D18");
        assertThat(d.arrival().scheduled()).isEqualTo(Instant.parse("2026-12-06T12:50:00Z"));
        assertThat(d.arrival().revised()).isNull();
        assertThat(d.arrival().actual()).isNull();

        assertThat(d.status()).isEqualTo("Expected");
        assertThat(d.aircraftModel()).isEqualTo("Boeing 737-800");
        assertThat(d.registration()).isEqualTo("EI-EMK");
        assertThat(d.fetchedAt()).isEqualTo(FETCHED_AT);

        assertThat(d.departureBest()).isEqualTo(d.departure().actual());
        assertThat(d.arrivalBest()).isEqualTo(d.arrival().scheduled());
    }

    @Test
    void prefersTheLegThatMatchesTheWatchedRoute() throws IOException {
        // First entry is an operator on another route; the watched STN->ARN leg is its codeshare.
        FlightDetails d = FlightDetailsMapper.map(fixture("details-codeshare.json"), Set.of("STN", "ARN"), FETCHED_AT)
                .orElseThrow();

        assertThat(d.arrival().iata()).isEqualTo("ARN");
        assertThat(d.departure().gate()).isEqualTo("12");
        assertThat(d.status()).isEqualTo("Expected");
    }

    @Test
    void fallsBackToTheFirstOperatingLegWhenTheRouteIsUnknown() throws IOException {
        FlightDetails d = FlightDetailsMapper.map(fixture("details-codeshare.json"), List.of(), FETCHED_AT)
                .orElseThrow();

        // No watched airports, so the first IsOperator entry wins, not the codeshare.
        assertThat(d.arrival().iata()).isEqualTo("AGP");
        assertThat(d.departure().gate()).isEqualTo("3");
    }

    @Test
    void keepsTheFirstLegWhenNoLegIsTheOperator() throws IOException {
        List<FlightDetailsMapper.Leg> legs = FlightDetailsMapper.parse(fixture("details-missing-gate.json"));

        FlightDetailsMapper.Leg picked = FlightDetailsMapper.select(legs, Set.of("XXX", "YYY"));
        assertThat(picked.arrival().iata()).isEqualTo("ARN");
    }

    @Test
    void leavesGateAndTerminalNullWhenTheProviderHasNotAssignedThem() throws IOException {
        FlightDetails d = map("details-missing-gate.json").orElseThrow();

        assertThat(d.departure().iata()).isEqualTo("STN");
        assertThat(d.departure().scheduled()).isEqualTo(Instant.parse("2026-12-06T10:05:00Z"));
        assertThat(d.departure().terminal()).isNull();
        assertThat(d.departure().gate()).isNull();
        assertThat(d.arrival().iata()).isEqualTo("ARN");
        assertThat(d.arrival().gate()).isNull();
    }

    @Test
    void anEmptyArrayIsNotAnAnswer() throws IOException {
        assertThat(map("details-empty.json")).isEmpty();
        assertThat(FlightDetailsMapper.map("[]", List.of(), FETCHED_AT)).isEmpty();
        assertThat(FlightDetailsMapper.map(null, List.of(), FETCHED_AT)).isEmpty();
        assertThat(FlightDetailsMapper.map("   ", List.of(), FETCHED_AT)).isEmpty();
    }

    @Test
    void readsTheProviderTimeFormats() {
        assertThat(AeroDataBoxJson.parseTime("2026-12-06 10:05Z")).isEqualTo(Instant.parse("2026-12-06T10:05:00Z"));
        assertThat(AeroDataBoxJson.parseTime("2026-12-06 10:05+01:00")).isEqualTo(Instant.parse("2026-12-06T09:05:00Z"));
        assertThat(AeroDataBoxJson.parseTime("2026-12-06T10:05:00Z")).isEqualTo(Instant.parse("2026-12-06T10:05:00Z"));
        assertThat(AeroDataBoxJson.parseTime("2026-12-06 10:05")).isEqualTo(Instant.parse("2026-12-06T10:05:00Z"));
        assertThat(AeroDataBoxJson.parseTime("not a date")).isNull();
        assertThat(AeroDataBoxJson.parseTime(null)).isNull();
    }

    @Test
    void anObjectIsReadAsAOneElementArray() throws IOException {
        String single = fixture("details-normal.json").replaceAll("(?s)^\\s*\\[|\\]\\s*$", "");
        FlightDetails d = FlightDetailsMapper.map(single, List.of(), FETCHED_AT).orElseThrow();
        assertThat(d.departure().iata()).isEqualTo("STN");

        assertThat(FlightDetailsMapper.parse("{\"status\":\"Expected\"}")).hasSize(1);
    }
}
