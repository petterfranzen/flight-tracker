package com.flighttracker.service;

import com.flighttracker.config.SqliteDataSourceConfig;
import com.flighttracker.model.FlightPosition;
import com.flighttracker.repository.FlightPositionRepository;
import com.flighttracker.service.FlightPhaseClassifier.FlightPhase;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;
import org.springframework.core.io.ClassPathResource;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.jdbc.datasource.init.ScriptUtils;

import javax.sql.DataSource;
import java.io.Closeable;
import java.nio.file.Path;
import java.sql.Connection;
import java.time.Clock;
import java.time.Instant;
import java.time.ZoneOffset;
import java.util.ArrayList;
import java.util.List;

import static org.assertj.core.api.Assertions.assertThat;

/** The phase shown for each report of real tracks: {seconds, altitude in m, vertical rate in m/s}, as received. */
class FlightPhasesIntegrationTest {

    private static final Instant T0 = Instant.parse("2026-12-30T12:00:00Z");
    private static final String ICAO = "4ca536";

    @TempDir
    Path tempDir;
    private DataSource dataSource;
    private FlightPositionRepository repository;
    private FlightPhases phases;

    @BeforeEach
    void setUp() throws Exception {
        dataSource = SqliteDataSourceConfig.buildDataSource(tempDir.resolve("phases.db").toString());
        JdbcClient jdbc = JdbcClient.create(dataSource);
        try (Connection connection = dataSource.getConnection()) {
            ScriptUtils.executeSqlScript(connection, new ClassPathResource("schema.sql"));
        }
        jdbc.sql("INSERT INTO aircraft (icao24, first_seen_at, last_seen_at) VALUES (:i, 0, 0)").param("i", ICAO).update();
        repository = new FlightPositionRepository(jdbc, Clock.fixed(T0, ZoneOffset.UTC));
        phases = new FlightPhases(repository);
    }

    @AfterEach
    void tearDown() throws Exception {
        if (dataSource instanceof Closeable closeable) closeable.close();
    }

    /** Stores the reports one by one and says what was shown after each. */
    private List<String> shown(double[][] track) {
        List<String> shown = new ArrayList<>();
        for (double[] r : track) {
            FlightPosition p = new FlightPosition(ICAO, "SAS532", T0.plusSeconds((long) r[0]), 59.6, 17.9, r[1], 230.0,
                    90.0, r[2], false, "opensky");
            repository.insertIgnoringDuplicate(p);
            shown.add(phases.of(p).orElseThrow().name());
        }
        return shown;
    }

    private static List<String> expect(String... namesAndCounts) {
        List<String> all = new ArrayList<>();
        for (String entry : namesAndCounts) {
            String[] parts = entry.split(" x");
            for (int i = 0; i < Integer.parseInt(parts[1]); i++) all.add(parts[0]);
        }
        return all;
    }

    @Test
    void climbThatLevelsOff_isCruisingFromTheFirstLevelReport() {
        assertThat(shown(new double[][]{
                {20, 10516, 4.55}, {36, 10577, 2.93}, {55, 10676, 5.85}, {72, 10737, 3.9}, {92, 10790, 0.33},
                {113, 10790, 0.33}, {129, 10790, 0.0}, {146, 10790, -0.33}, {200, 10798, 0.33}, {252, 10813, 0.65}}))
                .isEqualTo(expect("CLIMBING x4", "CRUISING x6"));
    }

    @Test
    void stepClimbAtCruise_isClimbingInBetween() {
        assertThat(shown(new double[][]{
                {0, 11079, 1.3}, {20, 11095, 0.98}, {36, 11118, 1.63}, {56, 11156, 3.25}, {72, 11209, 2.93},
                {92, 11255, 3.9}, {113, 11331, 1.95}, {129, 11346, 0.65}, {146, 11354, 0.98}, {167, 11392, 2.28},
                {176, 11407, 1.63}, {200, 11430, 0.98}}))
                .isEqualTo(expect("CRUISING x3", "CLIMBING x9"));
    }

    @Test
    void turbulenceAtCruise_staysCruising() {
        assertThat(shown(new double[][]{
                {0, 10112, -0.65}, {158, 10081, 0.98}, {178, 10089, 0.0}, {195, 10104, -0.98}, {214, 10089, 1.3},
                {230, 10089, 0.0}, {250, 10096, 1.3}, {255, 10096, -0.98}, {287, 10081, -1.3}, {302, 10089, -0.98},
                {323, 10089, 0.65}, {339, 10089, -1.63}}))
                .isEqualTo(expect("CRUISING x12"));
    }

    @Test
    void descentWithALevelPart_isLevelThereAndNotCruising() {
        assertThat(shown(new double[][]{
                {0, 6180, -3.58}, {350, 4945, 1.63}, {725, 4945, 0.0}, {1085, 4938, 0.33}, {1443, 3924, -7.48}}))
                .isEqualTo(expect("DESCENDING x1", "LEVEL x3", "DESCENDING x1"));
    }

    @Test
    void aGapInTheReports_doesNotKeepAnAircraftThatLevelledOffClimbing() {
        // Six minutes between reports, 600 m higher after one of them: "Climbing" beside +0.0 m/s.
        assertThat(shown(new double[][]{
                {0, 10866.12, 0.33}, {362, 10850.88, 0.33}, {729, 10843.26, 0.33}, {1091, 11437.62, 0.0},
                {1333, 11422.38, 0.33}, {1355, 11422.38, 0.0}, {1375, 11430.0, 0.65}}))
                .isEqualTo(expect("CRUISING x7"));
    }

    @Test
    void levelAtALowAltitude_isNotCruising() {
        assertThat(shown(new double[][]{{0, 900, 0.0}, {20, 2990, 0.0}, {40, 3000, 0.0}}))
                .isEqualTo(expect("LEVEL x2", "CRUISING x1"));
    }

    @Test
    void onTheGround_isOnGround() {
        assertThat(phases.of(new FlightPosition(ICAO, "SAS532", T0, 59.6, 17.9, null, 5.0, 90.0, null, true, "opensky")))
                .contains(FlightPhase.ON_GROUND);
    }

    @Test
    void aReportFromTheAirWithoutAltitude_isNotOnGround() {
        assertThat(shown(new double[][]{{0, 11000, 0.0}})).isEqualTo(expect("CRUISING x1"));
        assertThat(phases.of(withoutAltitude(0.0))).contains(FlightPhase.LEVEL);
        assertThat(phases.of(withoutAltitude(1.5))).contains(FlightPhase.LEVEL);
        assertThat(phases.of(withoutAltitude(6.2))).contains(FlightPhase.CLIMBING);
        assertThat(phases.of(withoutAltitude(null))).isEmpty();
    }

    private static FlightPosition withoutAltitude(Double verticalRateMs) {
        return new FlightPosition(ICAO, "SAS532", T0.plusSeconds(20), 59.6, 17.9, null, 230.0, 90.0, verticalRateMs, false,
                "opensky");
    }

    @Test
    void takeoffBelowSeaLevel_isTakingOffFromTheFirstReport() {
        assertThat(shown(new double[][]{{0, -15, 8.0}, {20, 130, 9.1}})).isEqualTo(expect("TAKING_OFF x2"));
    }
}
