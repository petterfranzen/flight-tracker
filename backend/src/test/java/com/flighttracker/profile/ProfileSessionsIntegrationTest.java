package com.flighttracker.profile;

import com.flighttracker.config.SqliteDataSourceConfig;
import com.flighttracker.model.Profile;
import com.flighttracker.repository.ProfileRepository;
import com.flighttracker.repository.ProfileSessionRepository;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;
import org.springframework.core.io.ClassPathResource;
import org.springframework.dao.DataAccessException;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.jdbc.datasource.DataSourceTransactionManager;
import org.springframework.jdbc.datasource.init.ResourceDatabasePopulator;
import org.springframework.transaction.support.TransactionTemplate;

import javax.sql.DataSource;
import java.io.Closeable;
import java.nio.file.Path;
import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.time.ZoneId;
import java.time.ZoneOffset;
import java.util.ArrayList;
import java.util.List;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

/** The limits of a stored session (section9-hq #577), against a real SQLite file and a clock the test moves. */
class ProfileSessionsIntegrationTest {

    private static final Instant SIGN_IN = Instant.parse("2026-12-01T12:00:00Z");

    @TempDir
    Path tempDir;

    private DataSource dataSource;
    private JdbcClient jdbc;
    private Instant now = SIGN_IN;
    private ProfileSessions sessions;
    private ProfileRepository profiles;
    private Profile profile;

    private final Clock clock = new Clock() {
        @Override
        public Instant instant() {
            return now;
        }

        @Override
        public ZoneId getZone() {
            return ZoneOffset.UTC;
        }

        @Override
        public Clock withZone(ZoneId zone) {
            return this;
        }
    };

    @BeforeEach
    void setUp() {
        dataSource = SqliteDataSourceConfig.buildDataSource(tempDir.resolve("sessions.db").toString());
        new ResourceDatabasePopulator(new ClassPathResource("schema.sql")).execute(dataSource);
        jdbc = JdbcClient.create(dataSource);
        profiles = new ProfileRepository(jdbc, clock);
        sessions = new ProfileSessions(new ProfileSessionRepository(jdbc),
                new TransactionTemplate(new DataSourceTransactionManager(dataSource)), clock);
        profile = profiles.insertIfAbsent("p1", "google", "hash-p1").orElseThrow();
    }

    @AfterEach
    void tearDown() throws Exception {
        ((Closeable) dataSource).close();
    }

    private long rows() {
        return jdbc.sql("SELECT COUNT(*) FROM profile_session").query(Long.class).single();
    }

    private Instant lastUsed() {
        return Instant.ofEpochMilli(jdbc.sql("SELECT last_used_at FROM profile_session").query(Long.class).single());
    }

    @Test
    void aSessionSignsItsProfileIn() {
        assertThat(sessions.find(sessions.start(profile))).contains(profile);
    }

    @Test
    void theRowHoldsAHashThatIsNoUseAsACookie() {
        String token = sessions.start(profile);

        String stored = jdbc.sql("SELECT id_hash FROM profile_session").query(String.class).single();
        assertThat(stored).matches("[0-9a-f]{64}").isNotEqualTo(token);
        assertThat(sessions.find(stored)).as("the stolen hash as a cookie").isEmpty();
        assertThat(sessions.find(stored.substring(0, 43))).as("the hash cut to a token's length").isEmpty();
    }

    @Test
    void unknownAndMalformedTokensSignNobodyIn() {
        sessions.start(profile);
        for (String token : new String[] {null, "", "A".repeat(43), "x".repeat(5000), "' OR 1=1 --"}) {
            assertThat(sessions.find(token)).as("token %s", token).isEmpty();
        }
    }

    @Test
    void anUnusedSessionEndsAtTheIdleLimit() {
        String token = sessions.start(profile);

        now = SIGN_IN.plus(ProfileSessions.IDLE_LIMIT).minusMillis(1);
        String justInTime = sessions.start(profile);
        assertThat(sessions.find(token)).isPresent();

        now = now.plus(ProfileSessions.IDLE_LIMIT);
        assertThat(sessions.find(token)).as("unused for the whole limit since its last use").isEmpty();
        assertThat(sessions.find(justInTime)).isEmpty();
    }

    @Test
    void aSessionUsedDailyStillEndsAtTheAbsoluteLimit() {
        String token = sessions.start(profile);
        for (int day = 1; day < ProfileSessions.ABSOLUTE_LIMIT.toDays(); day++) {
            now = SIGN_IN.plus(Duration.ofDays(day));
            assertThat(sessions.find(token)).as("day %d", day).isPresent();
        }

        now = SIGN_IN.plus(ProfileSessions.ABSOLUTE_LIMIT).minusMillis(1);
        assertThat(sessions.find(token)).isPresent();
        now = SIGN_IN.plus(ProfileSessions.ABSOLUTE_LIMIT);
        assertThat(sessions.find(token)).isEmpty();
    }

    @Test
    void useIsWrittenAtMostHourly() {
        String token = sessions.start(profile);

        now = SIGN_IN.plus(Duration.ofMinutes(59));
        sessions.find(token);
        assertThat(lastUsed()).isEqualTo(SIGN_IN);

        now = SIGN_IN.plus(Duration.ofHours(1));
        sessions.find(token);
        assertThat(lastUsed()).isEqualTo(now);
    }

    @Test
    void endingASessionEndsOnlyThatOne() {
        String phone = sessions.start(profile);
        String laptop = sessions.start(profile);

        sessions.end(phone);

        assertThat(sessions.find(phone)).isEmpty();
        assertThat(sessions.find(laptop)).isPresent();
        assertThat(rows()).isEqualTo(1);
    }

    @Test
    void aSessionWhoseProfileIsGoneSignsNobodyIn() {
        // The previous jar's account delete does not know the session table.
        String token = sessions.start(profile);
        profiles.deleteById(profile.id());

        assertThat(sessions.find(token)).isEmpty();
    }

    @Test
    void thePruneDeletesOnlyExpiredRows() {
        sessions.start(profile);
        now = SIGN_IN.plus(ProfileSessions.IDLE_LIMIT);
        String fresh = sessions.start(profile);

        sessions.prune();

        assertThat(rows()).isEqualTo(1);
        assertThat(sessions.find(fresh)).isPresent();
    }

    @Test
    void aFullProfileKeepsTheSessionJustStartedAfterTheClockStepsBack() {
        for (int i = 0; i < ProfileSessions.MAX_PER_PROFILE; i++) {
            sessions.start(profile);
        }
        now = SIGN_IN.minus(Duration.ofHours(1));

        String newest = sessions.start(profile);

        assertThat(sessions.find(newest)).isPresent();
        assertThat(rows()).isEqualTo(ProfileSessions.MAX_PER_PROFILE);
    }

    @Test
    void replacingASessionEndsOnlyThePreviousOne() {
        String previous = sessions.start(profile);
        List<String> elsewhere = new ArrayList<>();
        for (int i = 1; i < ProfileSessions.MAX_PER_PROFILE; i++) {
            elsewhere.add(sessions.start(profile));
        }

        String next = sessions.replace(previous, profile);

        assertThat(sessions.find(next)).contains(profile);
        assertThat(sessions.find(previous)).isEmpty();
        assertThat(elsewhere).as("a full profile's other browsers stay signed in")
                .allSatisfy(token -> assertThat(sessions.find(token)).isPresent());
    }

    @Test
    void aSessionThatCannotBeReplacedStaysSignedIn() {
        String previous = sessions.start(profile);
        jdbc.sql("""
                CREATE TRIGGER refuse_sessions BEFORE INSERT ON profile_session
                BEGIN SELECT RAISE(ABORT, 'refused by the test'); END
                """).update();

        assertThatThrownBy(() -> sessions.replace(previous, profile)).isInstanceOf(DataAccessException.class);

        assertThat(sessions.find(previous)).contains(profile);
        assertThat(rows()).isEqualTo(1);
    }

    @Test
    void aSignInOvertakenByAnAccountDeleteLeavesNoRow() {
        profiles.deleteById(profile.id());

        assertThat(sessions.find(sessions.start(profile))).isEmpty();
        assertThat(rows()).isZero();
    }

    @Test
    void aProfileKeepsItsMostRecentlyUsedSessionsUpToTheCap() {
        Profile other = profiles.insertIfAbsent("p2", "google", "hash-p2").orElseThrow();
        String others = sessions.start(other);
        List<String> tokens = new ArrayList<>();
        for (int i = 0; i < ProfileSessions.MAX_PER_PROFILE; i++) {
            tokens.add(sessions.start(profile));
        }
        now = SIGN_IN.plus(Duration.ofHours(2));
        sessions.find(tokens.getFirst()); // the oldest, but now the last used

        String newest = sessions.start(profile);

        assertThat(rows()).isEqualTo(ProfileSessions.MAX_PER_PROFILE + 1L);
        assertThat(sessions.find(newest)).isPresent();
        assertThat(sessions.find(tokens.getFirst())).isPresent();
        assertThat(sessions.find(tokens.get(1))).as("the least recently used is signed out").isEmpty();
        assertThat(sessions.find(others)).as("another profile's session is untouched").isPresent();
    }
}
