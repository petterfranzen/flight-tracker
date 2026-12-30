package com.flighttracker.service.live;

import com.flighttracker.config.SqliteDataSourceConfig;
import com.flighttracker.repository.AircraftRepository;
import com.flighttracker.service.enrichment.AircraftInfo;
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
import java.util.List;
import java.util.stream.Stream;

import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.when;

/** The search box's aircraft details against a real aircraft table. */
class LiveAircraftInfoIntegrationTest {

    private static final Instant T = Instant.parse("2026-12-29T12:00:00Z");
    private static final AircraftInfo A380 = new AircraftInfo("Airbus A380 861", "A6-EUV", "Emirates Airline");

    @TempDir
    Path tempDir;
    private DataSource dataSource;
    private AircraftRepository repository;
    private final Clock clock = mock(Clock.class);
    private LiveAircraftInfo info;

    @BeforeEach
    void setUp() throws Exception {
        dataSource = SqliteDataSourceConfig.buildDataSource(tempDir.resolve("info.db").toString());
        try (Connection c = dataSource.getConnection()) {
            ScriptUtils.executeSqlScript(c, new ClassPathResource("schema.sql"));
        }
        repository = new AircraftRepository(JdbcClient.create(dataSource), Clock.fixed(T, ZoneOffset.UTC));
        Stream.of("live01", "live02", "gone01").forEach(repository::insertIfAbsent);
        when(clock.instant()).thenReturn(T);
        info = new LiveAircraftInfo(repository, clock);
    }

    @AfterEach
    void tearDown() throws Exception {
        if (dataSource instanceof Closeable c) c.close();
    }

    @Test
    void holdsTheLiveAircraftWithAnyDetails_andReadsThemAgainAfterAMinute() {
        List<LiveAircraft> live = List.of(live("live01"), live("live02"));
        repository.updateEnrichment("live01", A380, T);
        repository.updateEnrichment("gone01", A380, T);

        assertThat(info.of(live)).containsOnlyKeys("live01").containsEntry("live01", A380);

        AircraftInfo registrationOnly = new AircraftInfo(null, "SE-ROA", null);
        repository.updateEnrichment("live02", registrationOnly, T);
        when(clock.instant()).thenReturn(T.plus(LiveAircraftInfo.MAX_AGE));
        assertThat(info.of(live)).containsOnlyKeys("live01");
        when(clock.instant()).thenReturn(T.plus(LiveAircraftInfo.MAX_AGE).plusMillis(1));
        assertThat(info.of(live)).containsEntry("live02", registrationOnly);
    }

    private static LiveAircraft live(String icao24) {
        return new LiveAircraft(1L, icao24, null, T, 59.0, 18.0, null, null, null, null, false, "opensky",
                null, null, null, null, null);
    }
}
