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
import java.util.List;
import java.util.Optional;

import static org.assertj.core.api.Assertions.assertThat;
import static org.springframework.security.test.web.servlet.request.SecurityMockMvcRequestPostProcessors.oidcLogin;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.get;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.post;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.jsonPath;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.status;

/**
 * Design section9-hq #84, step 5b-3 (D4): {@code POST /api/profile/merge}, the
 * first-sign-in union of a browser's lists with the profile's, against the real
 * repositories, transaction and body-size filter on a throwaway SQLite file.
 *
 * <p>What is pinned: the answer is the merged {@code {favorites, watched}} in the
 * {@code GET /api/profile} shape; the server's row wins on an equal key; a request
 * over 200 favourites or 50 watched flights, or with a bad row, is a {@code 400}
 * that creates nothing; a union over a cap is a {@code 409} that writes nothing;
 * signed out is the chain's {@code 401}, no CSRF token a {@code 403}. No response
 * carries the profile id, the subject or its hash (design 3).
 */
@SpringBootTest(
        classes = ProfileMergeIntegrationTest.MinimalApp.class,
        properties = {
                "spring.main.banner-mode=off",
                "flighttracker.profile.enabled=true",
                "server.servlet.session.cookie.secure=false",
                "flighttracker.oauth.google.client-id=test-client-id",
                "flighttracker.oauth.google.client-secret=test-client-secret",
                "flighttracker.profile.public-base-url=https://flight.pastabake.cloud",
                "flighttracker.profile.subject-pepper=profile-merge-test-pepper-0123456789abcdef"
        })
@AutoConfigureMockMvc
class ProfileMergeIntegrationTest {

    private static final Instant NOW = Instant.parse("2026-10-01T12:00:00Z");
    private static final java.util.concurrent.atomic.AtomicInteger SEQ =
            new java.util.concurrent.atomic.AtomicInteger();
    private static final String DATE = "2026-10-01";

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
            Path db = Files.createTempFile("profile-merge-", ".db");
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
    private ProfileRepository profiles;

    @Autowired
    private ProfileResolver resolver;

    @Autowired
    private FavoriteRepository favorites;

    @Autowired
    private WatchedFlightRepository watchedFlights;

    @Autowired
    private SubjectHash subjectHash;

    private Cookie csrfToken;
    private String subject;

    @BeforeEach
    void readTheCsrfToken() throws Exception {
        subject = "profile-merge-subject-" + SEQ.incrementAndGet();
        csrfToken = mvc.perform(get("/api/ping")).andReturn().getResponse().getCookie("XSRF-TOKEN");
        assertThat(csrfToken).as("a readable XSRF-TOKEN cookie").isNotNull();
    }

    private MockHttpServletRequestBuilder signedInMerge(String body) {
        return post("/api/profile/merge")
                .contentType(MediaType.APPLICATION_JSON)
                .content(body)
                .with(signedIn())
                .cookie(csrfToken)
                .header("X-XSRF-TOKEN", csrfToken.getValue());
    }

    private org.springframework.test.web.servlet.request.RequestPostProcessor signedIn() {
        ClientRegistration google = registrations.findByRegistrationId(OAuthClientConfig.GOOGLE_REGISTRATION_ID);
        return oidcLogin().clientRegistration(google).idToken(token -> token.claim("sub", subject));
    }

    /** The profile the test seeds before a merge, exactly as a sign-in would resolve it. */
    private String existingProfile() {
        return resolver.resolve("google", subject).id();
    }

    private Optional<Profile> storedProfile() {
        return profiles.findByProviderAndSubjectHash("google", subjectHash.of("google", subject));
    }

    private static String merge(List<String> favorites, List<String> watched) {
        return "{\"favorites\":[" + String.join(",", favorites) + "],\"watched\":[" + String.join(",", watched) + "]}";
    }

    private static String route(String key, String name) {
        return "{\"kind\":\"route\",\"itemKey\":\"" + key + "\",\"data\":{\"name\":\"" + name + "\"}}";
    }

    private static String watched(String flightNumber, String label) {
        return "{\"flightNumber\":\"" + flightNumber + "\",\"flightDate\":\"" + DATE
                + "\",\"airport\":\"ESSA\",\"label\":\"" + label + "\"}";
    }

    private static List<String> routes(int count) {
        return java.util.stream.IntStream.range(0, count).mapToObj(i -> route("R" + i, "local")).toList();
    }

    private static List<String> watchedList(int count) {
        return java.util.stream.IntStream.range(0, count).mapToObj(i -> watched("W" + i, "local")).toList();
    }

    @Test
    void theMergeIsAUnionWhereTheServerRowWins() throws Exception {
        String id = existingProfile();
        favorites.upsert(new FavoriteRepository.Key(id, "route", "ESSA-ESGG"), "{\"name\":\"server\"}");
        favorites.upsert(new FavoriteRepository.Key(id, "aircraft", "48415e"), "{\"name\":\"server only\"}");
        watchedFlights.upsert(new WatchedFlightRepository.Key(id, "BA123", DATE, "ESSA"), "server");

        mvc.perform(signedInMerge(merge(
                        List.of(route("ESSA-ESGG", "local"), route("ESGG-EKCH", "local only")),
                        List.of(watched("BA123", "local"), watched("SK1", "local only")))))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.favorites.length()").value(3))
                .andExpect(jsonPath("$.favorites[?(@.itemKey=='ESSA-ESGG')].data.name").value("server"))
                .andExpect(jsonPath("$.favorites[?(@.itemKey=='ESGG-EKCH')].data.name").value("local only"))
                .andExpect(jsonPath("$.favorites[?(@.itemKey=='48415e')].kind").value("aircraft"))
                .andExpect(jsonPath("$.watched.length()").value(2))
                .andExpect(jsonPath("$.watched[?(@.flightNumber=='BA123')].label").value("server"))
                .andExpect(jsonPath("$.watched[?(@.flightNumber=='SK1')].flightDate").value(DATE))
                .andExpect(jsonPath("$.watched[?(@.flightNumber=='SK1')].airport").value("ESSA"))
                .andExpect(jsonPath("$.provider").doesNotExist());

        assertThat(favorites.find(new FavoriteRepository.Key(id, "route", "ESSA-ESGG"))).get()
                .extracting(f -> f.data()).isEqualTo("{\"name\":\"server\"}");
        assertThat(favorites.findByProfileId(id)).hasSize(3);
        assertThat(watchedFlights.find(new WatchedFlightRepository.Key(id, "BA123", DATE, "ESSA"))).get()
                .extracting(w -> w.label()).isEqualTo("server");
        assertThat(watchedFlights.findByProfileId(id)).hasSize(2);
    }

    @Test
    void aFirstSightMergeCreatesTheProfileAndAKeyPostedTwiceKeepsItsFirstRow() throws Exception {
        mvc.perform(signedInMerge(merge(
                        List.of(route("ESSA-ESGG", "first"), route("ESSA-ESGG", "second")),
                        List.of(watched("BA123", "first"), watched("BA123", "second")))))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.favorites.length()").value(1))
                .andExpect(jsonPath("$.favorites[0].data.name").value("first"))
                .andExpect(jsonPath("$.watched.length()").value(1))
                .andExpect(jsonPath("$.watched[0].label").value("first"));
        assertThat(storedProfile()).isPresent();
    }

    @Test
    void anEmptyMergeAnswersTheServerLists() throws Exception {
        String id = existingProfile();
        favorites.upsert(new FavoriteRepository.Key(id, "route", "ESSA-ESGG"), "{\"name\":\"server\"}");

        mvc.perform(signedInMerge(merge(List.of(), List.of())))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.favorites.length()").value(1))
                .andExpect(jsonPath("$.watched.length()").value(0));
    }

    @Test
    void aFullSizeMergeFitsTheBodyCap() throws Exception {
        // 200 realistic favourites are far over the 16 KB single-write cap.
        String data = "\"x\":\"" + "d".repeat(300) + "\"";
        List<String> big = java.util.stream.IntStream.range(0, 200)
                .mapToObj(i -> "{\"kind\":\"route\",\"itemKey\":\"R" + i + "\",\"data\":{" + data + "}}")
                .toList();
        String body = merge(big, watchedList(50));
        assertThat(body.length()).isGreaterThan(16 * 1024);

        mvc.perform(signedInMerge(body))
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.favorites.length()").value(200))
                .andExpect(jsonPath("$.watched.length()").value(50));
    }

    @Test
    void tooManyItemsInTheRequestIsA400ThatCreatesNothing() throws Exception {
        mvc.perform(signedInMerge(merge(routes(201), List.of())))
                .andExpect(status().isBadRequest())
                .andExpect(jsonPath("$.field").value("favorites"));
        mvc.perform(signedInMerge(merge(List.of(), watchedList(51))))
                .andExpect(status().isBadRequest())
                .andExpect(jsonPath("$.field").value("watched"));
        assertThat(storedProfile()).as("checked before the first-sight resolve").isEmpty();
    }

    @Test
    void aBadBodyIsA400ThatWritesNothing() throws Exception {
        String id = existingProfile();
        String[] bad = {
                "{\"watched\":[]}",
                "{\"favorites\":[]}",
                "{\"favorites\":[null],\"watched\":[]}",
                merge(List.of(route("ESSA-ESGG", "ok"), "{\"kind\":\"ship\",\"itemKey\":\"X\",\"data\":{}}"), List.of()),
                merge(List.of(route("ESSA-ESGG", "ok"), "{\"kind\":\"route\",\"itemKey\":\"X\",\"data\":[1]}"), List.of()),
                merge(List.of(route("ESSA-ESGG", "ok")),
                        List.of("{\"flightNumber\":\"BA1\",\"flightDate\":\"2026-13-99\",\"airport\":\"ESSA\"}"))
        };
        for (String body : bad) {
            mvc.perform(signedInMerge(body))
                    .andExpect(status().isBadRequest())
                    .andExpect(jsonPath("$.field").isString());
        }
        mvc.perform(signedInMerge("{not json")).andExpect(status().isBadRequest());
        mvc.perform(signedInMerge("[]")).andExpect(status().isBadRequest());

        assertThat(favorites.findByProfileId(id)).as("a rejected merge writes nothing").isEmpty();
        assertThat(watchedFlights.findByProfileId(id)).isEmpty();
    }

    @Test
    void aUnionOverTheFavoriteCapIsA409ThatWritesNothing() throws Exception {
        String id = existingProfile();
        for (int i = 0; i < 199; i++) {
            favorites.upsert(new FavoriteRepository.Key(id, "aircraft", "S" + i), "{}");
        }

        mvc.perform(signedInMerge(merge(List.of(route("NEW-1", "a"), route("NEW-2", "b")),
                        List.of(watched("BA123", "x")))))
                .andExpect(status().isConflict())
                .andExpect(jsonPath("$.field").value("favorites"));

        assertThat(favorites.findByProfileId(id)).as("the first new row is rolled back too").hasSize(199);
        assertThat(watchedFlights.findByProfileId(id)).isEmpty();
    }

    @Test
    void aUnionOverTheWatchedCapIsA409ThatWritesNothing() throws Exception {
        String id = existingProfile();
        for (int i = 0; i < 50; i++) {
            watchedFlights.upsert(new WatchedFlightRepository.Key(id, "S" + i, DATE, "ESSA"), "server");
        }

        mvc.perform(signedInMerge(merge(List.of(route("NEW-1", "a")), List.of(watched("S0", "dup"), watched("NEW", "x")))))
                .andExpect(status().isConflict())
                .andExpect(jsonPath("$.field").value("watchedFlights"));

        assertThat(favorites.findByProfileId(id)).as("the favourite written first is rolled back").isEmpty();
        assertThat(watchedFlights.findByProfileId(id)).hasSize(50);
    }

    @Test
    void aSignedOutMergeIsUnauthorized() throws Exception {
        mvc.perform(post("/api/profile/merge")
                        .contentType(MediaType.APPLICATION_JSON)
                        .content(merge(List.of(), List.of()))
                        .cookie(csrfToken).header("X-XSRF-TOKEN", csrfToken.getValue()))
                .andExpect(status().isUnauthorized());
    }

    @Test
    void aMergeWithoutACsrfTokenIsForbiddenAndWritesNothing() throws Exception {
        mvc.perform(post("/api/profile/merge")
                        .contentType(MediaType.APPLICATION_JSON)
                        .content(merge(List.of(route("ESSA-ESGG", "x")), List.of()))
                        .with(signedIn()))
                .andExpect(status().isForbidden());
        assertThat(storedProfile()).isEmpty();
    }

    @Test
    void noResponseCarriesTheProfileIdOrSubject() throws Exception {
        String id = existingProfile();
        String ok = mvc.perform(signedInMerge(merge(List.of(route("ESSA-ESGG", "x")), List.of(watched("BA1", "y")))))
                .andReturn().getResponse().getContentAsString();
        String error = mvc.perform(signedInMerge(merge(routes(201), List.of())))
                .andReturn().getResponse().getContentAsString();
        String hash = subjectHash.of("google", subject);
        for (String body : List.of(ok, error)) {
            assertThat(body).doesNotContain(id).doesNotContain(subject).doesNotContain(hash);
        }
    }

    @Test
    void mergesWhileAnotherConnectionWritesNeverFail() throws Exception {
        // Production's pollers commit constantly. A merge transaction that read before
        // writing failed with SQLITE_BUSY_SNAPSHOT (a 500) when one committed in between.
        String other = resolver.resolve("google", subject + "-other-writer").id();
        java.util.concurrent.atomic.AtomicBoolean stop = new java.util.concurrent.atomic.AtomicBoolean();
        java.util.concurrent.atomic.AtomicInteger writes = new java.util.concurrent.atomic.AtomicInteger();
        Thread writer = new Thread(() -> {
            while (!stop.get()) {
                favorites.upsert(new FavoriteRepository.Key(other, "route", "W-" + (writes.get() % 50)),
                        "{\"n\":" + writes.incrementAndGet() + "}");
            }
        });
        writer.start();
        try {
            for (int round = 0; round < 30; round++) {
                subject = "profile-merge-concurrent-" + SEQ.incrementAndGet();
                int r = round;
                List<String> rows = java.util.stream.IntStream.range(0, 20)
                        .mapToObj(i -> route("C" + r + "-" + i, "local")).toList();
                mvc.perform(signedInMerge(merge(rows, watchedList(5))))
                        .andExpect(status().isOk())
                        .andExpect(jsonPath("$.favorites.length()").value(20))
                        .andExpect(jsonPath("$.watched.length()").value(5));
            }
        } finally {
            stop.set(true);
            writer.join();
        }
        assertThat(writes.get()).as("the other connection really wrote meanwhile").isGreaterThan(30);
    }
}
