package com.flighttracker.config;

import com.flighttracker.controller.ProfileController;
import com.flighttracker.controller.ProfileDataController;
import com.flighttracker.controller.SessionSignOut;
import com.flighttracker.model.Profile;
import com.flighttracker.profile.AccountTag;
import com.flighttracker.profile.ProfileAuthentication;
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
import org.springframework.test.web.servlet.MvcResult;
import org.springframework.test.web.servlet.request.MockHttpServletRequestBuilder;
import org.springframework.test.web.servlet.request.RequestPostProcessor;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.RestController;

import javax.sql.DataSource;
import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.time.Clock;
import java.time.Instant;
import java.time.ZoneOffset;
import java.util.List;
import java.util.Optional;
import java.util.concurrent.atomic.AtomicInteger;

import static org.assertj.core.api.Assertions.assertThat;
import static org.springframework.security.test.web.servlet.request.SecurityMockMvcRequestPostProcessors.authentication;
import static org.springframework.security.test.web.servlet.request.SecurityMockMvcRequestPostProcessors.oidcLogin;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.delete;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.get;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.post;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.put;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.status;

/**
 * Design section9-hq #84, step 5c-2 (design §2.1): {@code DELETE /api/profile}
 * erases the signed-in profile with its favourites and watched flights, then
 * signs out — the account's sessions are deleted and {@code FT_SESSION} cleared — and
 * answers {@code 204} whether a profile existed or not. Real repositories against
 * a throwaway SQLite file.
 *
 * <p>What is pinned: the rows are gone and another profile's rows are not; a
 * delete with nothing to delete is still {@code 204} and creates no profile; the
 * session is invalid afterwards, so a follow-up {@code GET /api/profile} on it is
 * the chain's {@code 401}; CSRF is enforced ({@code 403}, nothing deleted); a
 * signed-out delete is a {@code 401}.
 */
@SpringBootTest(
        classes = ProfileDeleteMockMvcTest.MinimalApp.class,
        properties = {
                "spring.main.banner-mode=off",
                "flighttracker.profile.enabled=true",
                "server.servlet.session.cookie.secure=false",
                "flighttracker.oauth.google.client-id=test-client-id",
                "flighttracker.oauth.google.client-secret=test-client-secret",
                "flighttracker.profile.public-base-url=https://flight.pastabake.cloud",
                "flighttracker.profile.subject-pepper=profile-delete-test-pepper-0123456789abcdef"
        })
@AutoConfigureMockMvc
class ProfileDeleteMockMvcTest {

    private static final Instant NOW = Instant.parse("2026-10-01T12:00:00Z");
    private static final AtomicInteger SEQ = new AtomicInteger();

    @SpringBootConfiguration
    @EnableAutoConfiguration(exclude = DataSourceAutoConfiguration.class)
    @EnableConfigurationProperties({ProfileProperties.class, OAuthClientProperties.class})
    @Import({ProfileSecurityConfig.class, OAuthClientConfig.class, ProfileController.class,
            ProfileDataController.class, SessionSignOut.class, ProfileResolver.class, SubjectHash.class,
            ProfileRepository.class, ProfileSessionRepository.class, ProfileSessions.class,
            FavoriteRepository.class, WatchedFlightRepository.class,
            ProfileService.class, ProfileReader.class,
            ProfileWriteRateLimiter.class})
    static class MinimalApp {

        /** A throwaway SQLite file; the app's own schema.sql runs against it at startup. */
        @Bean
        DataSource dataSource() throws IOException {
            Path db = Files.createTempFile("profile-delete-", ".db");
            db.toFile().deleteOnExit();
            return SqliteDataSourceConfig.buildDataSource(db.toString());
        }

        @Bean
        JdbcClient jdbcClient(DataSource dataSource) {
            return JdbcClient.create(dataSource);
        }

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
    private ProfileResolver resolver;

    @Autowired
    private ProfileSessions sessions;

    @Autowired
    private ProfileRepository profiles;

    @Autowired
    private FavoriteRepository favorites;

    @Autowired
    private WatchedFlightRepository watchedFlights;

    @Autowired
    private SubjectHash subjectHash;

    @Autowired
    private JdbcClient jdbc;

    private Cookie csrfToken;
    private String subject;

    @BeforeEach
    void freshSubjectAndToken() throws Exception {
        subject = "profile-delete-subject-" + SEQ.incrementAndGet();
        csrfToken = mvc.perform(get("/api/ping")).andReturn().getResponse().getCookie("XSRF-TOKEN");
        assertThat(csrfToken).as("a readable XSRF-TOKEN cookie").isNotNull();
    }

    private RequestPostProcessor signedIn() {
        ClientRegistration google = registrations.findByRegistrationId(OAuthClientConfig.GOOGLE_REGISTRATION_ID);
        return oidcLogin().clientRegistration(google).idToken(token -> token.claim("sub", subject));
    }

    /** A profile for {@link #subject} holding one favourite and one watched flight. */
    private Profile profileWithRows(String forSubject) {
        Profile profile = resolver.resolve("google", forSubject);
        favorites.upsert(new FavoriteRepository.Key(profile.id(), "route", "ESSA-ESGG"), "{}");
        watchedFlights.upsert(new WatchedFlightRepository.Key(profile.id(), "BA123", "2026-10-01", "ESSA"), "x");
        return profile;
    }

    private Optional<Profile> storedProfile(String forSubject) {
        return profiles.findByProviderAndSubjectHash("google", subjectHash.of("google", forSubject));
    }

    /** The cookie of a browser that has signed in as {@link #subject}. */
    private Cookie signedInCookie() {
        return new Cookie("FT_SESSION", sessions.start(resolver.resolve("google", subject)));
    }

    /** Every kind of write under /api/profile, as a page of the account {@code tag} names sends it. */
    private List<MockHttpServletRequestBuilder> writesFor(String tag) {
        String favorite = "{\"kind\":\"aircraft\",\"itemKey\":\"4aad15\",\"data\":{\"icao24\":\"4aad15\"}}";
        String flight = "{\"flightNumber\":\"SK1\",\"flightDate\":\"2026-10-01\",\"airport\":\"ARN\",\"label\":\"x\"}";
        return List.of(
                        put("/api/profile/favorite").content(favorite),
                        put("/api/profile/watched").content(flight),
                        post("/api/profile/merge")
                                .content("{\"favorites\":[" + favorite + "],\"watched\":[" + flight + "]}"),
                        delete("/api/profile/favorite?kind=aircraft&itemKey=4aad15"),
                        delete("/api/profile/watched?flightNumber=SK1&flightDate=2026-10-01&airport=ARN"),
                        delete("/api/profile"))
                .stream()
                .map(request -> request.contentType(MediaType.APPLICATION_JSON).with(signedIn()).cookie(csrfToken)
                        .header("X-XSRF-TOKEN", csrfToken.getValue())
                        .header(AccountTag.HEADER, tag))
                .toList();
    }

    @Test
    void aWriteMeantForAnotherAccountIsA412AndChangesNothing() throws Exception {
        Profile mine = resolver.resolve("google", subject);
        Profile other = resolver.resolve("google", subject + "-other");
        favorites.upsert(new FavoriteRepository.Key(mine.id(), "aircraft", "48415e"), "{}");

        for (MockHttpServletRequestBuilder write : writesFor(AccountTag.of(other))) {
            mvc.perform(write).andExpect(status().isPreconditionFailed());
        }

        assertThat(profiles.findByProviderAndSubjectHash("google", subjectHash.of("google", subject))).isPresent();
        assertThat(favorites.findByProfileId(mine.id())).hasSize(1);
        assertThat(watchedFlights.findByProfileId(mine.id())).isEmpty();
        assertThat(favorites.findByProfileId(other.id())).isEmpty();
    }

    @Test
    void aWriteNamingTheSessionsOwnAccountIsDone() throws Exception {
        for (MockHttpServletRequestBuilder write : writesFor(AccountTag.of(resolver.resolve("google", subject)))) {
            mvc.perform(write).andExpect(status().is2xxSuccessful());
        }
        assertThat(profiles.findByProviderAndSubjectHash("google", subjectHash.of("google", subject))).isEmpty();
    }

    @Test
    void aDeleteErasesTheProfileAndItsRowsAndAnswers204() throws Exception {
        Profile profile = profileWithRows(subject);

        mvc.perform(delete("/api/profile").with(signedIn())
                        .cookie(csrfToken).header("X-XSRF-TOKEN", csrfToken.getValue()))
                .andExpect(status().isNoContent());

        assertThat(storedProfile(subject)).as("the profile row is gone").isEmpty();
        assertThat(favorites.findByProfileId(profile.id())).as("its favourites are gone").isEmpty();
        assertThat(watchedFlights.findByProfileId(profile.id())).as("its watched flights are gone").isEmpty();
    }

    @Test
    void aDeleteLeavesOtherProfilesAndFlightPositionsAlone() throws Exception {
        Profile other = profileWithRows(subject + "-other");
        profileWithRows(subject);
        long positionsBefore = jdbc.sql("SELECT COUNT(*) FROM flight_position").query(Long.class).single();

        mvc.perform(delete("/api/profile").with(signedIn())
                        .cookie(csrfToken).header("X-XSRF-TOKEN", csrfToken.getValue()))
                .andExpect(status().isNoContent());

        assertThat(profiles.findById(other.id())).as("another profile is untouched").isPresent();
        assertThat(favorites.findByProfileId(other.id())).hasSize(1);
        assertThat(watchedFlights.findByProfileId(other.id())).hasSize(1);
        assertThat(jdbc.sql("SELECT COUNT(*) FROM flight_position").query(Long.class).single())
                .as("flight_position is append-only and never touched by a profile delete")
                .isEqualTo(positionsBefore);
    }

    @Test
    void aDeleteWithNothingToDeleteIsStill204AndCreatesNoProfile() throws Exception {
        mvc.perform(delete("/api/profile").with(signedIn())
                        .cookie(csrfToken).header("X-XSRF-TOKEN", csrfToken.getValue()))
                .andExpect(status().isNoContent());

        assertThat(storedProfile(subject)).as("the delete's lookup never inserts").isEmpty();
    }

    @Test
    void aDeleteEndsEverySessionOfTheAccountAndClearsTheCookie() throws Exception {
        profileWithRows(subject);
        Cookie session = signedInCookie();
        Cookie otherBrowser = signedInCookie();
        mvc.perform(get("/api/profile").cookie(session))
                .andExpect(status().isOk());

        MvcResult result = mvc.perform(delete("/api/profile").cookie(session, csrfToken)
                        .header("X-XSRF-TOKEN", csrfToken.getValue()))
                .andExpect(status().isNoContent())
                .andReturn();

        assertThat(result.getResponse().getHeaders("Set-Cookie"))
                .as("the FT_SESSION cookie is cleared")
                .anySatisfy(cookie -> {
                    assertThat(cookie).startsWith("FT_SESSION=;");
                    assertThat(cookie).contains("Max-Age=0");
                });
        // Neither this session nor the account's session in another browser signs anyone in.
        mvc.perform(get("/api/profile").cookie(session))
                .andExpect(status().isUnauthorized());
        mvc.perform(get("/api/profile").cookie(otherBrowser))
                .andExpect(status().isUnauthorized());
        assertThat(storedProfile(subject)).as("the follow-up read did not recreate the profile").isEmpty();
    }

    @Test
    void aDeleteWithoutACsrfTokenIsForbiddenAndDeletesNothing() throws Exception {
        profileWithRows(subject);
        Cookie session = signedInCookie();

        mvc.perform(delete("/api/profile").cookie(session))
                .andExpect(status().isForbidden());

        assertThat(storedProfile(subject)).as("a rejected delete leaves the profile").isPresent();
        // A rejected delete leaves the session.
        mvc.perform(get("/api/profile").cookie(session)).andExpect(status().isOk());
    }

    @Test
    void aWriteOvertakenByTheDeleteLeavesNothingBehind() throws Exception {
        // What such a request looks like: signed in before the delete, written after it.
        Profile profile = profileWithRows(subject);
        RequestPostProcessor signedInBefore = authentication(new ProfileAuthentication(profile));
        mvc.perform(delete("/api/profile").cookie(signedInCookie(), csrfToken)
                        .header("X-XSRF-TOKEN", csrfToken.getValue()))
                .andExpect(status().isNoContent());

        String favorite = "{\"kind\":\"route\",\"itemKey\":\"A-B\",\"data\":{}}";
        String watched = "{\"flightNumber\":\"SK1\",\"flightDate\":\"2026-10-01\",\"airport\":\"ESSA\"}";
        for (MockHttpServletRequestBuilder write : List.of(
                put("/api/profile/favorite").content(favorite),
                put("/api/profile/watched").content(watched),
                post("/api/profile/merge").content("{\"favorites\":[" + favorite + "],\"watched\":[]}"),
                post("/api/profile/merge").content("{\"favorites\":[],\"watched\":[" + watched + "]}"))) {
            mvc.perform(write.contentType(MediaType.APPLICATION_JSON).with(signedInBefore)
                            .cookie(csrfToken).header("X-XSRF-TOKEN", csrfToken.getValue()))
                    .andExpect(status().isUnauthorized());
        }

        assertThat(favorites.findByProfileId(profile.id())).isEmpty();
        assertThat(watchedFlights.findByProfileId(profile.id())).isEmpty();
        assertThat(storedProfile(subject)).as("the profile is not recreated").isEmpty();
    }

    @Test
    void aSignedOutDeleteIsUnauthorized() throws Exception {
        mvc.perform(delete("/api/profile").cookie(csrfToken).header("X-XSRF-TOKEN", csrfToken.getValue()))
                .andExpect(status().isUnauthorized());
    }

    @Test
    void aDeleteIsExemptFromTheWriteRateLimit() throws Exception {
        profileWithRows(subject);
        // Use up the minute's writes (the clock is fixed), then one more is refused.
        for (int i = 0; i < ProfileWriteRateLimiter.MAX_WRITES_PER_MINUTE; i++) {
            mvc.perform(delete("/api/profile/favorite").param("kind", "route").param("itemKey", "X-" + i)
                            .with(signedIn()).cookie(csrfToken).header("X-XSRF-TOKEN", csrfToken.getValue()))
                    .andExpect(status().isNoContent());
        }
        mvc.perform(delete("/api/profile/favorite").param("kind", "route").param("itemKey", "over")
                        .with(signedIn()).cookie(csrfToken).header("X-XSRF-TOKEN", csrfToken.getValue()))
                .andExpect(status().isTooManyRequests());

        mvc.perform(delete("/api/profile").with(signedIn())
                        .cookie(csrfToken).header("X-XSRF-TOKEN", csrfToken.getValue()))
                .andExpect(status().isNoContent());

        assertThat(storedProfile(subject)).as("a rate-limited user can still leave").isEmpty();
    }
}
