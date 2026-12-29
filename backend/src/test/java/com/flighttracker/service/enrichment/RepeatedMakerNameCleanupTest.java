package com.flighttracker.service.enrichment;

import com.flighttracker.config.SqliteDataSourceConfig;
import com.flighttracker.repository.AircraftRepository;
import com.flighttracker.repository.AircraftRepository.ModelChange;
import com.flighttracker.repository.AppStateRepository;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.CsvSource;
import org.springframework.core.io.ClassPathResource;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.jdbc.datasource.init.ScriptUtils;

import javax.sql.DataSource;
import java.io.Closeable;
import java.nio.file.Path;
import java.sql.Connection;
import java.sql.DriverManager;
import java.sql.SQLException;
import java.sql.Statement;
import java.time.Clock;
import java.util.ArrayList;
import java.util.List;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatCode;
import static org.mockito.ArgumentMatchers.anyList;
import static org.mockito.ArgumentMatchers.argThat;
import static org.mockito.Mockito.doCallRealMethod;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.spy;
import static org.mockito.Mockito.times;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;

class RepeatedMakerNameCleanupTest {

    @TempDir
    Path tempDir;
    private DataSource dataSource;
    private JdbcClient jdbc;
    private AircraftRepository aircraft;
    private AppStateRepository appState;
    private RepeatedMakerNameCleanup cleanup;

    @BeforeEach
    void setUp() throws Exception {
        dataSource = SqliteDataSourceConfig.buildDataSource(tempDir.resolve("cleanup.db").toString());
        try (Connection c = dataSource.getConnection()) {
            ScriptUtils.executeSqlScript(c, new ClassPathResource("schema.sql"));
        }
        jdbc = JdbcClient.create(dataSource);
        aircraft = new AircraftRepository(jdbc, Clock.systemUTC());
        appState = new AppStateRepository(new JdbcTemplate(dataSource), Clock.systemUTC());
        cleanup = new RepeatedMakerNameCleanup(aircraft, appState);
    }

    @AfterEach
    void tearDown() throws Exception {
        if (dataSource instanceof Closeable c) c.close();
    }

    @ParameterizedTest
    @CsvSource({
            "Boeing BOEING 737-8200, Boeing 737-8200",
            "BOEING Boeing 737-8200, BOEING 737-8200",
            "De Havilland De Havilland Canada DHC-8, De Havilland Canada DHC-8",
            "Robin ROBIN, Robin",
            "Boeing BOEING-737, Boeing-737",
            "Airbus A320 251N, Airbus A320 251N",
            "Air Airbus A320, Air Airbus A320",
            "Boeing 737 737-800, Boeing 737 737-800",
            "Cessna 172 Cessna, Cessna 172 Cessna",
            "Boeing, Boeing",
    })
    void makerOnce_dropsOnlyAMakerRepeatedAtTheStart(String saved, String expected) {
        assertThat(RepeatedMakerNameCleanup.makerOnce(saved)).isEqualTo(expected);
    }

    @Test
    void correctsSavedNamesOnce() {
        save("aaa001", "Boeing BOEING 737-8200");
        save("aaa002", "Airbus A320 251N");
        save("aaa003", null);

        cleanup.run();

        assertThat(model("aaa001")).isEqualTo("Boeing 737-8200");
        assertThat(model("aaa002")).isEqualTo("Airbus A320 251N");
        assertThat(model("aaa003")).isNull();
        assertThat(appState.get(RepeatedMakerNameCleanup.DONE_KEY)).contains("1");

        save("aaa004", "Boeing BOEING 777");
        cleanup.run();
        assertThat(model("aaa004")).as("done once, never read again").isEqualTo("Boeing BOEING 777");
    }

    @Test
    void aNameSavedSinceItWasReadIsLeftAlone() {
        save("aaa001", "Boeing BOEING 737-8200");
        List<ModelChange> changes = aircraft.findModelChanges(RepeatedMakerNameCleanup::makerOnce);
        jdbc.sql("UPDATE aircraft SET model = 'Boeing 737 MAX 8-200'").update();

        assertThat(aircraft.applyModelChanges(changes)).isZero();
        assertThat(model("aaa001")).isEqualTo("Boeing 737 MAX 8-200");
    }

    @Test
    void aFailureNeitherStopsTheAppNorMarksItDone() {
        jdbc.sql("ALTER TABLE aircraft RENAME TO elsewhere").update();
        assertThatCode(cleanup::run).doesNotThrowAnyException();
        assertThat(appState.get(RepeatedMakerNameCleanup.DONE_KEY)).isEmpty();

        jdbc.sql("ALTER TABLE elsewhere RENAME TO aircraft").update();
        save("aaa001", "Boeing BOEING 737-8200");
        cleanup.run();
        assertThat(model("aaa001")).isEqualTo("Boeing 737-8200");
    }

    @Test
    void anErrorThatIsNotFromTheDatabaseDoesNotStopTheAppEither() {
        AppStateRepository broken = mock(AppStateRepository.class);
        when(broken.get(RepeatedMakerNameCleanup.DONE_KEY)).thenThrow(new IllegalStateException("broken"));
        assertThatCode(new RepeatedMakerNameCleanup(aircraft, broken)::run).doesNotThrowAnyException();
    }

    @Test
    void savesInBatches_andTheNextStartContinuesAfterOneFailed() {
        int rows = 2 * RepeatedMakerNameCleanup.BATCH_ROWS + 1;
        saveMany(rows);
        AircraftRepository batches = spy(aircraft);
        doCallRealMethod().doThrow(new IllegalStateException("cut short")).doCallRealMethod()
                .when(batches).applyModelChanges(anyList());
        cleanup = new RepeatedMakerNameCleanup(batches, appState);

        cleanup.run();
        assertThat(corrected()).isEqualTo(RepeatedMakerNameCleanup.BATCH_ROWS);
        assertThat(appState.get(RepeatedMakerNameCleanup.DONE_KEY)).isEmpty();

        cleanup.run();
        assertThat(corrected()).isEqualTo(rows);
        assertThat(appState.get(RepeatedMakerNameCleanup.DONE_KEY)).contains(String.valueOf(rows - RepeatedMakerNameCleanup.BATCH_ROWS));
        verify(batches, times(4)).applyModelChanges(argThat(b -> b.size() <= RepeatedMakerNameCleanup.BATCH_ROWS));
    }

    @Test
    void leavesTheWriteLockFreeBetweenBatches() {
        saveMany(2 * RepeatedMakerNameCleanup.BATCH_ROWS + 1);
        List<Integer> correctedAtEachPause = new ArrayList<>();
        cleanup = new RepeatedMakerNameCleanup(aircraft, appState) {
            @Override
            void pause() {
                correctedAtEachPause.add(corrected());
                writeWithoutWaiting();
            }
        };

        cleanup.run();

        assertThat(correctedAtEachPause)
                .containsExactly(RepeatedMakerNameCleanup.BATCH_ROWS, 2 * RepeatedMakerNameCleanup.BATCH_ROWS);
        assertThat(appState.get(RepeatedMakerNameCleanup.DONE_KEY)).isPresent();
    }

    @Test
    void stoppedDuringAPause_leavesTheRestToTheNextStart() {
        saveMany(RepeatedMakerNameCleanup.BATCH_ROWS + 1);

        Thread.currentThread().interrupt();
        cleanup.run();

        assertThat(Thread.interrupted()).as("still marked as stopping").isTrue();
        assertThat(corrected()).isEqualTo(RepeatedMakerNameCleanup.BATCH_ROWS);
        assertThat(appState.get(RepeatedMakerNameCleanup.DONE_KEY)).isEmpty();
    }

    /** Fails at once if the write lock is taken. */
    private void writeWithoutWaiting() {
        try (Connection c = DriverManager.getConnection("jdbc:sqlite:" + tempDir.resolve("cleanup.db"));
             Statement s = c.createStatement()) {
            s.execute("PRAGMA busy_timeout = 0");
            s.executeUpdate("UPDATE aircraft SET last_seen_at = 1 WHERE icao24 = '000001'");
        } catch (SQLException e) {
            throw new AssertionError("another writer could not get in", e);
        }
    }

    private void saveMany(int rows) {
        jdbc.sql("""
                WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?)
                INSERT INTO aircraft (icao24, model, first_seen_at, last_seen_at)
                SELECT printf('%06x', i), 'Boeing BOEING 737-8200', 0, 0 FROM n""").param(rows).update();
    }

    private int corrected() {
        return jdbc.sql("SELECT count(*) FROM aircraft WHERE model = 'Boeing 737-8200'").query(Integer.class).single();
    }

    private void save(String icao24, String model) {
        jdbc.sql("INSERT INTO aircraft (icao24, model, first_seen_at, last_seen_at) VALUES (?, ?, 0, 0)")
                .param(icao24).param(model).update();
    }

    private String model(String icao24) {
        return (String) jdbc.sql("SELECT model FROM aircraft WHERE icao24 = ?").param(icao24).query().singleRow().get("model");
    }
}
