package com.flighttracker.repository;

import com.flighttracker.config.SqliteDataSourceConfig;
import com.flighttracker.repository.CallsignRouteRepository.Row;
import com.flighttracker.service.enrichment.Route;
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
import java.time.Instant;
import java.util.LinkedHashMap;
import java.util.Map;

import static org.assertj.core.api.Assertions.assertThat;

/**
 * Characterization test for the callsign_route table: it pins the behaviour of
 * {@link CallsignRouteRepository#upsert} (a found route round-trips, a null
 * route is a confirmed miss, a rewrite overwrites cleanly) so a refactor of
 * that method can be shown to change nothing.
 */
class CallsignRouteRepositoryIntegrationTest {

    /** Whole-millis instant — the column stores epoch millis, so a sub-milli Instant would not survive the round trip. */
    private static final Instant T = Instant.parse("2026-10-01T12:00:00Z");

    /** The eight route columns in schema.sql, all written from the Route record. */
    private static final String[] ROUTE_COLUMNS = {
            "origin_airport", "origin_airport_name", "origin_airport_lat", "origin_airport_lon",
            "destination_airport", "destination_airport_name", "destination_airport_lat", "destination_airport_lon",
    };

    @TempDir
    Path tempDir;
    private DataSource dataSource;
    private JdbcClient jdbc;
    private CallsignRouteRepository repository;

    @BeforeEach
    void setUp() throws Exception {
        dataSource = SqliteDataSourceConfig.buildDataSource(tempDir.resolve("callsign-route.db").toString());
        jdbc = JdbcClient.create(dataSource);
        try (Connection c = dataSource.getConnection()) {
            ScriptUtils.executeSqlScript(c, new ClassPathResource("schema.sql"));
        }
        repository = new CallsignRouteRepository(jdbc);
    }

    @AfterEach
    void tearDown() throws Exception {
        if (dataSource instanceof Closeable c) c.close();
    }

    private Map<String, Object> rawRouteColumns(String callsign) {
        return jdbc.sql("SELECT * FROM callsign_route WHERE callsign = :callsign")
                .param("callsign", callsign)
                .query((rs, n) -> {
                    Map<String, Object> cols = new LinkedHashMap<>();
                    for (String col : ROUTE_COLUMNS) {
                        cols.put(col, rs.getObject(col));
                    }
                    return cols;
                }).single();
    }

    @Test
    void upsert_foundRoute_roundTrips() {
        Route route = new Route("ESSA", "Stockholm Arlanda", 59.65, 17.92,
                "ESMQ", "Kalmar Airport", 56.69, 16.29);

        repository.upsert("SAS123", route, T);

        assertThat(repository.findAll()).containsExactly(new Row("SAS123", true, route, T));
    }

    @Test
    void upsert_nullRoute_isAConfirmedMiss() {
        repository.upsert("NOPE1", null, T);

        Row row = repository.findAll().get(0);
        assertThat(row.found()).isFalse();
        assertThat(row.route()).isNull();
        assertThat(row.fetchedAt()).isEqualTo(T);

        assertThat(rawRouteColumns("NOPE1")).allSatisfy((column, value) ->
                assertThat(value).as("column %s is SQL NULL", column).isNull());
    }

    @Test
    void upsert_sameCallsign_overwrites_foundThenMiss() {
        Route route = new Route("ESSA", "Stockholm Arlanda", 59.65, 17.92,
                "ESMQ", "Kalmar Airport", 56.69, 16.29);
        repository.upsert("SAS123", route, T);
        repository.upsert("SAS123", null, T.plusSeconds(3600));

        assertThat(repository.findAll()).containsExactly(new Row("SAS123", false, null, T.plusSeconds(3600)));

        assertThat(rawRouteColumns("SAS123")).allSatisfy((column, value) ->
                assertThat(value).as("column %s is SQL NULL after the miss overwrite", column).isNull());
    }

    @Test
    void upsert_partialRoute_keepsNulls() {
        Route route = new Route("ESSA", null, null, null, "ESGG", null, null, null);

        repository.upsert("SAS999", route, T);

        assertThat(repository.findAll()).containsExactly(new Row("SAS999", true, route, T));
    }
}
