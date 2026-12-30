package com.flighttracker.service.enrichment;

import com.flighttracker.config.SqliteDataSourceConfig;
import com.flighttracker.repository.AppStateRepository;
import com.flighttracker.repository.CallsignRouteRepository;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;
import org.springframework.core.io.ClassPathResource;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.jdbc.datasource.init.ScriptUtils;

import javax.sql.DataSource;
import java.io.Closeable;
import java.nio.file.Path;
import java.sql.Connection;
import java.time.Clock;

import static org.assertj.core.api.Assertions.assertThat;

/** Against a real SQLite file: what the removal takes, what it leaves, and that it is off by default. */
class SavedAdsbdbRouteCleanupTest {

    private static final int CALLSIGNS = 4_500;   // more than two batches

    @TempDir
    Path tempDir;
    private DataSource dataSource;
    private JdbcClient jdbc;

    @BeforeEach
    void setUp() throws Exception {
        dataSource = SqliteDataSourceConfig.buildDataSource(tempDir.resolve("cleanup.db").toString());
        jdbc = JdbcClient.create(dataSource);
        try (Connection c = dataSource.getConnection()) {
            ScriptUtils.executeSqlScript(c, new ClassPathResource("schema.sql"));
        }
        jdbc.sql("""
                WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < :rows)
                INSERT INTO callsign_route (callsign, found, origin_airport, destination_airport, fetched_at)
                SELECT 'SAS' || i, 1, 'ESSA', 'EGLL', 1 FROM n
                """).param("rows", CALLSIGNS).update();
        jdbc.sql("INSERT INTO aircraft (icao24, registration, origin_airport, first_seen_at, last_seen_at) VALUES ('4ac9e5', 'SE-ROA', 'ESSA', 1, 1)").update();
        jdbc.sql("INSERT INTO aircraft (icao24, registration, destination_airport_lat, first_seen_at, last_seen_at) VALUES ('4ac9e6', 'SE-ROB', 59.6, 1, 1)").update();
        trainingRow("4ac9e5", 1);
    }

    @AfterEach
    void tearDown() throws Exception {
        if (dataSource instanceof Closeable c) c.close();
    }

    private void trainingRow(String icao24, long at) {
        jdbc.sql("""
                INSERT INTO track_end_feature (icao24, last_observed_at, captured_at, features_version,
                    origin_icao, destination_icao, last_lat, last_lon, point_count, state,
                    landing_probability)
                VALUES (:icao24, :at, :at, 1, 'ESSA', 'EGLL', 51.5, -0.4, 3, 'LANDED', 0.9)
                """).param("icao24", icao24).param("at", at).update();
    }

    private void start(boolean enabled) {
        new SavedAdsbdbRouteCleanup(new CallsignRouteRepository(jdbc), new AppStateRepository(new JdbcTemplate(dataSource), Clock.systemUTC()), enabled).run();
    }

    private int count(String fromWhere) {
        return jdbc.sql("SELECT count(*) FROM " + fromWhere).query(Integer.class).single();
    }

    @Test
    void off_touchesNothing() {
        start(false);

        assertThat(count("callsign_route")).isEqualTo(CALLSIGNS);
        assertThat(count("aircraft WHERE origin_airport IS NOT NULL OR destination_airport_lat IS NOT NULL")).isEqualTo(2);
        assertThat(count("track_end_feature WHERE origin_icao IS NOT NULL")).isEqualTo(1);
    }

    @Test
    void on_removesEverySavedRouteAndKeepsTheRest() {
        start(true);

        assertThat(count("callsign_route")).isZero();
        assertThat(count("aircraft WHERE origin_airport IS NOT NULL OR destination_airport_lat IS NOT NULL")).isZero();
        assertThat(count("aircraft WHERE registration IN ('SE-ROA', 'SE-ROB')")).isEqualTo(2);
        assertThat(count("track_end_feature WHERE origin_icao IS NOT NULL OR destination_icao IS NOT NULL")).isZero();
        assertThat(count("track_end_feature WHERE last_lat = 51.5 AND point_count = 3")).isEqualTo(1);
    }

    @Test
    void trainingRowsFromTheNewSource_areKeptAtTheNextStart() {
        start(true);
        trainingRow("4ac9e6", 2);

        start(true);

        assertThat(count("track_end_feature WHERE origin_icao = 'ESSA'")).isEqualTo(1);
    }
}
