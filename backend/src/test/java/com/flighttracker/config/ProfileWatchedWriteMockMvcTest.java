package com.flighttracker.config;

import com.flighttracker.controller.ProfileDataController;
import com.flighttracker.controller.SessionSignOut;
import com.flighttracker.model.Profile;
import com.flighttracker.profile.ProfileProperties;
import com.flighttracker.profile.ProfileReader;
import com.flighttracker.profile.ProfileResolver;
import com.flighttracker.profile.ProfileService;
import com.flighttracker.profile.ProfileSessions;
import com.flighttracker.profile.ProfileWriteRateLimiter;
import com.flighttracker.profile.SubjectHash;
import com.flighttracker.repository.FavoriteRepository;
import com.flighttracker.repository.ProfileRepository;
import com.flighttracker.repository.ProfileSessionRepository;
import com.flighttracker.repository.WatchedFlightRepository;
import jakarta.servlet.http.Cookie;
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
import org.springframework.security.oauth2.client.registration.ClientRegistration;
import org.springframework.security.oauth2.client.registration.ClientRegistrationRepository;
import org.springframework.test.web.servlet.MockMvc;
import org.springframework.test.web.servlet.request.MockHttpServletRequestBuilder;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.RestController;

import javax.sql.DataSource;
import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.time.Clock;
import java.time.Instant;
import java.time.ZoneOffset;
import java.util.Optional;

import static org.assertj.core.api.Assertions.assertThat;
import static org.springframework.security.test.web.servlet.request.SecurityMockMvcRequestPostProcessors.oidcLogin;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.delete;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.get;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.put;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.jsonPath;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.status;

/**
 * Design section9-hq #84, step 5b-2 (D4), the watched twin of
 * {@code ProfileFavoriteWriteMockMvcTest}: the watched-flight writes --
 * {@code PUT /api/profile/watched} upserts one, {@code DELETE
 * /api/profile/watched} removes one -- with the real repositories against a
 * throwaway SQLite file, so the cap (50) and the shapes are pinned end to end.
 *
 * <p>What is pinned: a signed-in write answers {@code 200} and stores the row,
 * a delete answers {@code 204} whether the row was there or not, a bad body or a
 * full profile answers {@code 400}/{@code 409} from the controller's own handler
 * (never a global one), the signed-out case is the chain's {@code 401}, and a
 * write with no CSRF token is a {@code 403}. No response ever carries the
 * profile id, the subject or its hash (design 3).
 */
@SpringBootTest(
        classes = ProfileWatchedWriteMockMvcTest.MinimalApp.class,
        properties = {
                "spring.main.banner-mode=off",
                "flighttracker.profile.enabled=true",
                "server.servlet.session.cookie.secure=false",
                "flighttracker.oauth.google.client-id=test-client-id",
                "flighttracker.oauth.google.client-secret=test-client-secret",
                "flighttracker.profile.public-base-url=https://flight.pastabake.cloud",
                "flighttracker.profile.subject-pepper=profile-watched-write-test-pepper"
        })
@AutoConfigureMockMvc
class ProfileWatchedWriteMockMvcTest {

    private static final Instant NOW = Instant.parse("2026-10-01T12:00:00Z");
    private static final java.util.concurrent.atomic.AtomicInteger SEQ =
            new java.util.concurrent.atomic.AtomicInteger();
    private static final String FLIGHT_NUMBER = "BA123";
    private static final String FLIGHT_DATE = "2026-10-01";
    private static final String AIRPORT = "ESSA";

    @SpringBootConfiguration
    @EnableAutoConfiguration(exclude = DataSourceAutoConfiguration.class)
    @EnableConfigurationProperties({ProfileProperties.class, OAuthClientProperties.class})
    @Import({ProfileSecurityConfig.class, OAuthClientConfig.class, ProfileDataController.class, SessionSignOut.class,
            ProfileResolver.class, SubjectHash.class, ProfileRepository.class, ProfileSessionRepository.class, ProfileSessions.class,
            FavoriteRepository.class,
            WatchedFlightRepository.class, ProfileService.class, ProfileReader.class,
            ProfileWriteRateLimiter.class})
    static class MinimalApp {

        /** A throwaway SQLite file; the app's own schema.sql runs against it at startup. */
        @Bean
        DataSource dataSource() throws IOException {
            Path db = Files.createTempFile("profile-watched-write-", ".db");
            db.toFile().deleteOnExit();
            return SqliteDataSourceConfig.buildDataSource(db.toString());
        }

        @Bean
        JdbcClient jdbcClient(DataSource dataSource) {
            return JdbcClient.create(dataSource);
        }

        /** A fixed clock so the resolved row and its timestamps are deterministic. */
        @Bean
        Clock clock() {
            return Clock.fixed(NOW, ZoneOffset.UTC);
        }

        /** A permitted GET the test reads the readable XSRF-TOKEN cookie off, as the SPA does. */
        @RestController
        static class PingEndpoint {
            @GetMapping("/api/ping")
            String ping() {
                return "ok";
            }
        }
    }

    @Autowired
    private MockMvc mvc;

    @Autowired
    private ClientRegistrationRepository registrations;

    @Autowired
    private ProfileRepository profiles;

    @Autowired
    private WatchedFlightRepository watchedFlights;

    @Autowired
    private SubjectHash subjectHash;

    private Cookie csrfToken;

    /**
     * One fresh subject per test: the context (and its throwaway DB) is shared,
     * so a distinct subject keeps each test on its own profile and its own rows.
     */
    private String subject;

    @BeforeEach
    void readTheCsrfToken() throws Exception {
        subject = "profile-watched-write-subject-" + SEQ.incrementAndGet();
        csrfToken = mvc.perform(get("/api/ping")).andReturn().getResponse().getCookie("XSRF-TOKEN");
        assertThat(csrfToken).as("a readable XSRF-TOKEN cookie").isNotNull();
    }

    /** A signed-in PUT of {@code body}, carrying the CSRF token the chain requires. */
    private MockHttpServletRequestBuilder signedInPut(String body) {
        return put("/api/profile/watched")
                .contentType(MediaType.APPLICATION_JSON)
                .content(body)
                .with(signedIn())
                .cookie(csrfToken)
                .header("X-XSRF-TOKEN", csrfToken.getValue());
    }

    private MockHttpServletRequestBuilder signedInDelete() {
        return delete("/api/profile/watched")
                .param("flightNumber", FLIGHT_NUMBER)
                .param("flightDate", FLIGHT_DATE)
                .param("airport", AIRPORT)
                .with(signedIn())
                .cookie(csrfToken)
                .header("X-XSRF-TOKEN", csrfToken.getValue());
    }

    /** The app's own Google registration, with a known subject. */
    private org.springframework.test.web.servlet.request.RequestPostProcessor signedIn() {
        ClientRegistration google = registrations.findByRegistrationId(OAuthClientConfig.GOOGLE_REGISTRATION_ID);
        return oidcLogin().clientRegistration(google).idToken(token -> token.claim("sub", subject));
    }

    /** The canonical watched body the tests write. */
    private static String watchedBody(String flightNumber, String flightDate, String airport, String label) {
        return "{\"flightNumber\":\"" + flightNumber + "\",\"flightDate\":\"" + flightDate
                + "\",\"airport\":\"" + airport + "\",\"label\":" + label + "}";
    }

    /** The profile the write resolved for {@link #subject}; its id is never exposed by the API. */
    private String profileId() {
        return storedProfile()
                .orElseThrow(() -> new AssertionError("the write must have created a profile row"))
                .id();
    }

    /** The profile row for {@link #subject}, if anything created one. */
    private Optional<Profile> storedProfile() {
        return profiles.findByProviderAndSubjectHash("google", subjectHash.of("google", subject));
    }

    private WatchedFlightRepository.Key key(String id) {
        return new WatchedFlightRepository.Key(id, FLIGHT_NUMBER, FLIGHT_DATE, AIRPORT);
    }

    @Test
    void aSignedInWriteIsOkAndStoresTheRow() throws Exception {
        mvc.perform(signedInPut(watchedBody(FLIGHT_NUMBER, FLIGHT_DATE, AIRPORT, "\"BA123 ESSA\"")))
                .andExpect(status().isOk());

        assertThat(watchedFlights.find(key(profileId())))
                .as("the watched flight is stored under the resolved profile")
                .isPresent()
                .get()
                .extracting(watched -> watched.label())
                .isEqualTo("BA123 ESSA");
    }

    @Test
    void aSecondWriteOfTheSameKeyReplacesIt() throws Exception {
        mvc.perform(signedInPut(watchedBody(FLIGHT_NUMBER, FLIGHT_DATE, AIRPORT, "\"first\"")))
                .andExpect(status().isOk());
        mvc.perform(signedInPut(watchedBody(FLIGHT_NUMBER, FLIGHT_DATE, AIRPORT, "\"second\"")))
                .andExpect(status().isOk());

        assertThat(watchedFlights.findByProfileId(profileId())).as("the key is replaced, not duplicated").hasSize(1);
        assertThat(watchedFlights.find(key(profileId()))).get().extracting(watched -> watched.label())
                .isEqualTo("second");
    }

    @Test
    void aDeleteRemovesTheRowAndAnswers204() throws Exception {
        mvc.perform(signedInPut(watchedBody(FLIGHT_NUMBER, FLIGHT_DATE, AIRPORT, "\"BA123 ESSA\"")))
                .andExpect(status().isOk());

        mvc.perform(signedInDelete()).andExpect(status().isNoContent());

        assertThat(watchedFlights.find(key(profileId()))).as("the row is gone").isEmpty();
    }

    @Test
    void aDeleteOfARowThatWasNeverThereIsStill204() throws Exception {
        mvc.perform(signedInDelete()).andExpect(status().isNoContent());
    }

    @Test
    void aMalformedWriteIsRejectedByTheControllerHandler() throws Exception {
        String[] bad = {
                // flightNumber missing / blank / too long
                "{\"flightDate\":\"" + FLIGHT_DATE + "\",\"airport\":\"" + AIRPORT + "\",\"label\":\"x\"}",
                "{\"flightNumber\":\"  \",\"flightDate\":\"" + FLIGHT_DATE + "\",\"airport\":\"" + AIRPORT + "\"}",
                "{\"flightNumber\":\"" + "F".repeat(17) + "\",\"flightDate\":\"" + FLIGHT_DATE
                        + "\",\"airport\":\"" + AIRPORT + "\"}",
                // flightDate missing / not a date / not yyyy-MM-dd
                "{\"flightNumber\":\"" + FLIGHT_NUMBER + "\",\"airport\":\"" + AIRPORT + "\"}",
                "{\"flightNumber\":\"" + FLIGHT_NUMBER + "\",\"flightDate\":\"2026-13-99\",\"airport\":\""
                        + AIRPORT + "\"}",
                "{\"flightNumber\":\"" + FLIGHT_NUMBER + "\",\"flightDate\":\"01-10-2026\",\"airport\":\""
                        + AIRPORT + "\"}",
                // airport missing / blank
                "{\"flightNumber\":\"" + FLIGHT_NUMBER + "\",\"flightDate\":\"" + FLIGHT_DATE + "\"}",
                "{\"flightNumber\":\"" + FLIGHT_NUMBER + "\",\"flightDate\":\"" + FLIGHT_DATE
                        + "\",\"airport\":\"  \"}",
                // label too long
                "{\"flightNumber\":\"" + FLIGHT_NUMBER + "\",\"flightDate\":\"" + FLIGHT_DATE + "\",\"airport\":\""
                        + AIRPORT + "\",\"label\":\"" + "L".repeat(81) + "\"}"
        };
        for (String body : bad) {
            mvc.perform(signedInPut(body))
                    .andExpect(status().isBadRequest())
                    .andExpect(jsonPath("$.field").isString());
        }
    }

    @Test
    void aMissingOrMalformedKeyOnDeleteIsA400() throws Exception {
        // flightNumber missing
        mvc.perform(delete("/api/profile/watched").param("flightDate", FLIGHT_DATE).param("airport", AIRPORT)
                        .with(signedIn()).cookie(csrfToken).header("X-XSRF-TOKEN", csrfToken.getValue()))
                .andExpect(status().isBadRequest());
        // blank airport
        mvc.perform(delete("/api/profile/watched").param("flightNumber", FLIGHT_NUMBER).param("flightDate", FLIGHT_DATE)
                        .param("airport", "  ")
                        .with(signedIn()).cookie(csrfToken).header("X-XSRF-TOKEN", csrfToken.getValue()))
                .andExpect(status().isBadRequest());
        // malformed flightDate
        mvc.perform(delete("/api/profile/watched").param("flightNumber", FLIGHT_NUMBER).param("flightDate", "xx")
                        .param("airport", AIRPORT)
                        .with(signedIn()).cookie(csrfToken).header("X-XSRF-TOKEN", csrfToken.getValue()))
                .andExpect(status().isBadRequest());
    }

    @Test
    void aRejectedWriteOrDeleteCreatesNoProfile() throws Exception {
        mvc.perform(signedInPut(watchedBody(FLIGHT_NUMBER, "2026-13-99", AIRPORT, "\"x\"")))
                .andExpect(status().isBadRequest());
        mvc.perform(delete("/api/profile/watched").param("flightNumber", FLIGHT_NUMBER)
                        .with(signedIn()).cookie(csrfToken).header("X-XSRF-TOKEN", csrfToken.getValue()))
                .andExpect(status().isBadRequest());

        assertThat(storedProfile())
                .as("validation runs before the first-sight resolve")
                .isEmpty();
    }

    @Test
    void aWriteOverTheWatchedCapIsA409AndWritesNothing() throws Exception {
        mvc.perform(signedInPut(watchedBody("K0", FLIGHT_DATE, AIRPORT, "\"K0\"")))
                .andExpect(status().isOk());
        String id = profileId();
        for (int i = 1; i < 50; i++) {
            watchedFlights.upsert(new WatchedFlightRepository.Key(id, "K" + i, FLIGHT_DATE, AIRPORT), "K" + i);
        }
        assertThat(watchedFlights.findByProfileId(id)).hasSize(50);

        mvc.perform(signedInPut(watchedBody("K-OVER", FLIGHT_DATE, AIRPORT, "\"over\"")))
                .andExpect(status().isConflict())
                .andExpect(jsonPath("$.field").value("watchedFlights"));

        assertThat(watchedFlights.findByProfileId(id)).as("the cap write stored nothing").hasSize(50);
        assertThat(watchedFlights.find(new WatchedFlightRepository.Key(id, "K-OVER", FLIGHT_DATE, AIRPORT)))
                .isEmpty();
    }

    @Test
    void aSignedOutWriteIsUnauthorized() throws Exception {
        mvc.perform(put("/api/profile/watched")
                        .contentType(MediaType.APPLICATION_JSON)
                        .content(watchedBody(FLIGHT_NUMBER, FLIGHT_DATE, AIRPORT, "\"x\""))
                        .cookie(csrfToken).header("X-XSRF-TOKEN", csrfToken.getValue()))
                .andExpect(status().isUnauthorized());
        mvc.perform(delete("/api/profile/watched").param("flightNumber", FLIGHT_NUMBER)
                        .param("flightDate", FLIGHT_DATE).param("airport", AIRPORT)
                        .cookie(csrfToken).header("X-XSRF-TOKEN", csrfToken.getValue()))
                .andExpect(status().isUnauthorized());
    }

    @Test
    void aWriteWithoutACsrfTokenIsForbidden() throws Exception {
        mvc.perform(put("/api/profile/watched")
                        .contentType(MediaType.APPLICATION_JSON)
                        .content(watchedBody(FLIGHT_NUMBER, FLIGHT_DATE, AIRPORT, "\"x\""))
                        .with(signedIn()))
                .andExpect(status().isForbidden());
    }

    @Test
    void anErrorBodyNeverCarriesTheProfileIdOrSubject() throws Exception {
        // A valid write first, so the profile (and its id) exists for the bad one to leak.
        mvc.perform(signedInPut(watchedBody(FLIGHT_NUMBER, FLIGHT_DATE, AIRPORT, "\"x\"")))
                .andExpect(status().isOk());

        String body = mvc.perform(signedInPut(watchedBody(FLIGHT_NUMBER, "x", AIRPORT, "\"x\"")))
                .andReturn().getResponse().getContentAsString();
        assertThat(body).doesNotContain(profileId()).doesNotContain(subject);
    }
}
