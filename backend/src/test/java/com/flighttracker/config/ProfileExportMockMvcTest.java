package com.flighttracker.config;

import com.flighttracker.controller.ProfileDataController;
import com.flighttracker.controller.SessionSignOut;
import com.flighttracker.model.Profile;
import com.flighttracker.profile.ProfileProperties;
import com.flighttracker.profile.ProfileReader;
import com.flighttracker.profile.ProfileResolver;
import com.flighttracker.profile.ProfileService;
import com.flighttracker.profile.ProfileSessions;
import com.flighttracker.profile.ProfileRateLimiter;
import com.flighttracker.profile.SubjectHash;
import com.flighttracker.repository.FavoriteRepository;
import com.flighttracker.repository.ProfileRepository;
import com.flighttracker.repository.ProfileSessionRepository;
import com.flighttracker.repository.WatchedFlightRepository;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.SpringBootConfiguration;
import org.springframework.boot.autoconfigure.EnableAutoConfiguration;
import org.springframework.boot.context.properties.EnableConfigurationProperties;
import org.springframework.boot.jdbc.autoconfigure.DataSourceAutoConfiguration;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.boot.webmvc.test.autoconfigure.AutoConfigureMockMvc;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Import;
import org.springframework.http.MediaType;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.mock.web.MockHttpServletResponse;
import org.springframework.security.oauth2.client.registration.ClientRegistration;
import org.springframework.security.oauth2.client.registration.ClientRegistrationRepository;
import org.springframework.test.annotation.DirtiesContext;
import org.springframework.test.web.servlet.MockMvc;
import org.springframework.test.web.servlet.request.RequestPostProcessor;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.ObjectMapper;

import javax.sql.DataSource;
import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.time.Clock;
import java.time.Instant;
import java.time.ZoneOffset;
import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.atomic.AtomicInteger;

import static org.assertj.core.api.Assertions.assertThat;
import static org.springframework.security.test.web.servlet.request.SecurityMockMvcRequestPostProcessors.oidcLogin;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.get;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.content;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.status;

/**
 * Design section9-hq #84, step 5c-1 (D4): {@code GET /api/profile/export} hands a
 * signed-in person their data as a JSON attachment — {@code {provider, createdAt,
 * favorites, watched}} in that order — with the real repositories against a
 * throwaway SQLite file.
 *
 * <p>What is pinned: the attachment header, the exact field set and order, the
 * rows in the {@code GET /api/profile} item shapes, an export of a never-seen
 * profile (empty lists, not a 404), the signed-out {@code 401}, and that the body
 * never carries the profile id, the subject or its hash (design §3).
 */
@SpringBootTest(
        classes = ProfileExportMockMvcTest.MinimalApp.class,
        properties = {
                "spring.main.banner-mode=off",
                "flighttracker.profile.enabled=true",
                "server.servlet.session.cookie.secure=false",
                "flighttracker.oauth.google.client-id=test-client-id",
                "flighttracker.oauth.google.client-secret=test-client-secret",
                "flighttracker.profile.public-base-url=https://flight.pastabake.cloud",
                "flighttracker.profile.subject-pepper=profile-export-test-pepper-0123456789abcdef"
        })
@AutoConfigureMockMvc
class ProfileExportMockMvcTest {

    private static final Instant NOW = Instant.parse("2026-10-01T12:00:00Z");
    private static final AtomicInteger SEQ = new AtomicInteger();

    @SpringBootConfiguration
    @EnableAutoConfiguration(exclude = DataSourceAutoConfiguration.class)
    @EnableConfigurationProperties({ProfileProperties.class, OAuthClientProperties.class})
    @Import({ProfileSecurityConfig.class, OAuthClientConfig.class, ProfileDataController.class, SessionSignOut.class,
            ProfileResolver.class, SubjectHash.class, ProfileRepository.class, ProfileSessionRepository.class, ProfileSessions.class,
            FavoriteRepository.class,
            WatchedFlightRepository.class, ProfileService.class, ProfileReader.class,
            ProfileRateLimiter.class})
    static class MinimalApp {

        /** A throwaway SQLite file; the app's own schema.sql runs against it at startup. */
        @Bean
        DataSource dataSource() throws IOException {
            Path db = Files.createTempFile("profile-export-", ".db");
            db.toFile().deleteOnExit();
            return SqliteDataSourceConfig.buildDataSource(db.toString());
        }

        @Bean
        JdbcClient jdbcClient(DataSource dataSource) {
            return JdbcClient.create(dataSource);
        }

        /** A fixed clock, so createdAt is a known value. */
        @Bean
        Clock clock() {
            return Clock.fixed(NOW, ZoneOffset.UTC);
        }
    }

    @Autowired
    private MockMvc mvc;

    @Autowired
    private ClientRegistrationRepository registrations;

    @Autowired
    private ProfileResolver resolver;

    @Autowired
    private FavoriteRepository favorites;

    @Autowired
    private WatchedFlightRepository watchedFlights;

    @Autowired
    private SubjectHash subjectHash;

    @Autowired
    private ObjectMapper json;

    /** One fresh subject per test: the context and its DB are shared. */
    private String subject;

    @BeforeEach
    void freshSubject() {
        subject = "profile-export-subject-" + SEQ.incrementAndGet();
    }

    private RequestPostProcessor signedIn() {
        ClientRegistration google = registrations.findByRegistrationId(OAuthClientConfig.GOOGLE_REGISTRATION_ID);
        return oidcLogin().clientRegistration(google).idToken(token -> token.claim("sub", subject));
    }

    private MockHttpServletResponse export() throws Exception {
        return mvc.perform(get("/api/profile/export").with(signedIn()))
                .andExpect(status().isOk())
                .andReturn().getResponse();
    }

    @Test
    void theExportIsAJsonAttachment() throws Exception {
        MockHttpServletResponse response = export();

        assertThat(response.getContentType()).startsWith(MediaType.APPLICATION_JSON_VALUE);
        assertThat(response.getHeader("Content-Disposition"))
                .isEqualTo("attachment; filename=\"flight-tracker-profile.json\"");
    }

    @Test
    void theBodyIsProviderCreatedAtFavoritesAndWatchedWithTheRows() throws Exception {
        Profile profile = resolver.resolve("google", subject);
        favorites.upsert(new FavoriteRepository.Key(profile.id(), "route", "ESSA-ESGG"),
                "{\"origin\":\"ESSA\",\"destination\":\"ESGG\"}");
        watchedFlights.upsert(new WatchedFlightRepository.Key(profile.id(), "BA123", "2026-10-01", "ESSA"),
                "BA123 ESSA");

        JsonNode body = json.readTree(export().getContentAsString());

        List<String> fields = new ArrayList<>(body.propertyNames());
        assertThat(fields).as("the D4 export shape, in order")
                .containsExactly("provider", "createdAt", "favorites", "watched");
        assertThat(body.get("provider").asString()).isEqualTo("google");
        assertThat(body.get("createdAt").asString()).isEqualTo("2026-10-01T12:00:00Z");
        assertThat(body.get("favorites")).hasSize(1);
        JsonNode favorite = body.get("favorites").get(0);
        assertThat(favorite.get("kind").asString()).isEqualTo("route");
        assertThat(favorite.get("itemKey").asString()).isEqualTo("ESSA-ESGG");
        assertThat(favorite.get("data").get("destination").asString()).isEqualTo("ESGG");
        assertThat(body.get("watched")).hasSize(1);
        JsonNode watched = body.get("watched").get(0);
        assertThat(watched.get("flightNumber").asString()).isEqualTo("BA123");
        assertThat(watched.get("flightDate").asString()).isEqualTo("2026-10-01");
        assertThat(watched.get("airport").asString()).isEqualTo("ESSA");
        assertThat(watched.get("label").asString()).isEqualTo("BA123 ESSA");
    }

    @Test
    void anExportOfANeverSeenProfileHasEmptyLists() throws Exception {
        JsonNode body = json.readTree(export().getContentAsString());

        assertThat(body.get("favorites")).isEmpty();
        assertThat(body.get("watched")).isEmpty();
    }

    @Test
    void theExportNeverCarriesTheProfileIdSubjectOrHash() throws Exception {
        Profile profile = resolver.resolve("google", subject);
        favorites.upsert(new FavoriteRepository.Key(profile.id(), "route", "ESSA-ESGG"), "{}");

        String body = export().getContentAsString();

        assertThat(body)
                .doesNotContain(profile.id())
                .doesNotContain(subject)
                .doesNotContain(subjectHash.of("google", subject))
                .doesNotContain("profileId")
                .doesNotContain("subject");
    }

    @Test
    @DirtiesContext(methodMode = DirtiesContext.MethodMode.AFTER_METHOD)
    void theExportSharesTheProfilesRequestAllowance() throws Exception {
        for (int i = 0; i < ProfileRateLimiter.MAX_PER_MINUTE; i++) {
            export();
        }
        mvc.perform(get("/api/profile/export").with(signedIn()))
                .andExpect(status().isTooManyRequests())
                .andExpect(content().json("{\"error\":\"Too Many Requests\"}"));
    }

    @Test
    void aSignedOutExportIsUnauthorized() throws Exception {
        mvc.perform(get("/api/profile/export"))
                .andExpect(status().isUnauthorized());
    }
}
