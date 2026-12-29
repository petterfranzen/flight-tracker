package com.flighttracker.config;

import com.flighttracker.profile.ProfileRateLimiter;
import com.flighttracker.profile.ProfileReader;
import com.flighttracker.profile.ProfileResolver;
import com.flighttracker.profile.ProfileSessions;
import com.flighttracker.profile.SubjectHash;
import com.flighttracker.repository.FavoriteRepository;
import com.flighttracker.repository.ProfileRepository;
import com.flighttracker.repository.ProfileSessionRepository;
import com.flighttracker.repository.WatchedFlightRepository;
import org.springframework.boot.test.context.TestConfiguration;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Import;

import javax.sql.DataSource;
import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;

/**
 * What the flag-on chain needs behind it, for tests that are not about the stored
 * rows: the real profile and session classes over a throwaway SQLite file.
 */
@TestConfiguration
@Import({ProfileResolver.class, ProfileReader.class, ProfileRateLimiter.class, ProfileSessions.class,
        ProfileRepository.class, ProfileSessionRepository.class,
        FavoriteRepository.class, WatchedFlightRepository.class, ClockConfig.class})
class ProfileStoreTestConfig {

    @Bean
    DataSource dataSource() throws IOException {
        Path db = Files.createTempFile("profile-store-", ".db");
        db.toFile().deleteOnExit();
        return SqliteDataSourceConfig.buildDataSource(db.toString());
    }

    @Bean
    SubjectHash subjectHash() {
        return new SubjectHash("profile-store-test-pepper-0123456789abcdef");
    }
}
