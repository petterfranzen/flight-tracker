package com.flighttracker.service.enrichment;

import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;
import org.springframework.core.io.ClassPathResource;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.datasource.DriverManagerDataSource;
import org.springframework.jdbc.datasource.init.ScriptUtils;

import java.nio.file.Path;
import java.sql.Connection;
import java.sql.Statement;
import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.util.ArrayList;
import java.util.List;

import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.when;

/** The real airports.tsv into a temp-file SQLite with the unmodified schema.sql. */
class AirportSeedServiceTest {

    @TempDir
    Path tempDir;

    private final Clock clock = mock(Clock.class);
    private final List<Object> events = new ArrayList<>();
    private Instant now = Instant.parse("2027-01-05T10:00:00Z");
    private DriverManagerDataSource dataSource;
    private JdbcTemplate jdbcTemplate;
    private AirportSeedService service;

    @BeforeEach
    void setUp() throws Exception {
        when(clock.instant()).thenAnswer(call -> now);
        // As in production, but giving up on the write lock at once.
        dataSource = new DriverManagerDataSource("jdbc:sqlite:" + tempDir.resolve("airports.db") + "?journal_mode=WAL&busy_timeout=20");
        jdbcTemplate = new JdbcTemplate(dataSource);
        try (Connection connection = dataSource.getConnection()) {
            ScriptUtils.executeSqlScript(connection, new ClassPathResource("schema.sql"));
        }
        service = new AirportSeedService(jdbcTemplate, events::add, clock);
    }

    private int airports() {
        return jdbcTemplate.queryForObject("SELECT count(*) FROM airport", Integer.class);
    }

    @Test
    void aBusyDatabaseIsTriedAgainAtTheNextCheck() throws Exception {
        try (Connection other = dataSource.getConnection(); Statement statement = other.createStatement()) {
            statement.execute("BEGIN IMMEDIATE");
            service.syncWhenDue();
            statement.execute("ROLLBACK");
        }
        assertThat(airports()).isZero();
        assertThat(events).isEmpty();

        now = now.plus(Duration.ofMinutes(1));
        service.syncWhenDue();
        assertThat(airports()).isGreaterThan(9_000);
        assertThat(events).hasSize(1);
    }

    @Test
    void onceInItIsLeftAloneForADay() {
        service.syncWhenDue();
        jdbcTemplate.update("DELETE FROM airport");

        now = now.plus(Duration.ofHours(24)).minusSeconds(1);
        service.syncWhenDue();
        assertThat(airports()).isZero();

        now = now.plusSeconds(1);
        service.syncWhenDue();
        assertThat(airports()).isGreaterThan(9_000);
        assertThat(events).hasSize(2);
    }
}
