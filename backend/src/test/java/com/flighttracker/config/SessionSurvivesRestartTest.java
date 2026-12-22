package com.flighttracker.config;

import com.flighttracker.controller.AuthController;
import com.flighttracker.controller.ProfileController;
import com.flighttracker.controller.ProfileDataController;
import com.flighttracker.controller.SessionSignOut;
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
import org.junit.jupiter.api.AfterAll;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeAll;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;
import org.springframework.boot.SpringBootConfiguration;
import org.springframework.boot.autoconfigure.EnableAutoConfiguration;
import org.springframework.boot.builder.SpringApplicationBuilder;
import org.springframework.boot.context.properties.EnableConfigurationProperties;
import org.springframework.boot.jdbc.autoconfigure.DataSourceAutoConfiguration;
import org.springframework.context.ConfigurableApplicationContext;
import org.springframework.context.annotation.Import;
import org.springframework.jdbc.core.simple.JdbcClient;

import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.file.Path;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.stream.Collectors;

import static org.assertj.core.api.Assertions.assertThat;

/**
 * A signed-in browser stays signed in across a deploy (section9-hq #577): real
 * logins over HTTP, and each "restart" closes the whole application context and
 * starts a new one on the same SQLite file.
 */
class SessionSurvivesRestartTest {

    @SpringBootConfiguration
    @EnableAutoConfiguration(exclude = DataSourceAutoConfiguration.class)
    @EnableConfigurationProperties({ProfileProperties.class, OAuthClientProperties.class})
    @Import({SqliteDataSourceConfig.class, ClockConfig.class, ProfileSecurityConfig.class,
            ProfileController.class, ProfileDataController.class, AuthController.class, SessionSignOut.class,
            ProfileResolver.class, ProfileReader.class, ProfileService.class, ProfileSessions.class,
            ProfileWriteRateLimiter.class, SubjectHash.class, ProfileRepository.class,
            ProfileSessionRepository.class, FavoriteRepository.class, WatchedFlightRepository.class})
    static class App {
    }

    private static FakeOidcProvider provider;

    @TempDir
    Path tempDir;

    private ConfigurableApplicationContext app;

    @BeforeAll
    static void startProvider() throws Exception {
        provider = new FakeOidcProvider();
    }

    @AfterAll
    static void stopProvider() {
        provider.close();
    }

    @BeforeEach
    void firstStart() {
        start(true);
    }

    @AfterEach
    void stop() {
        app.close();
    }

    private void restart(boolean signInOn) {
        app.close();
        start(signInOn);
    }

    private void start(boolean signInOn) {
        String registration = "--spring.security.oauth2.client.registration.fake.";
        app = new SpringApplicationBuilder(App.class).run(
                "--spring.main.banner-mode=off",
                "--server.port=0",
                "--server.address=127.0.0.1",
                "--server.servlet.session.cookie.secure=false",
                "--flighttracker.db-path=" + tempDir.resolve("ft.db"),
                "--flighttracker.profile.enabled=" + signInOn,
                "--flighttracker.profile.subject-pepper=restart-test-pepper-0123456789abcdef",
                "--spring.security.oauth2.client.provider.fake.issuer-uri=" + provider.issuer(),
                registration + "client-id=" + FakeOidcProvider.CLIENT_ID,
                registration + "client-secret=" + FakeOidcProvider.CLIENT_SECRET,
                registration + "scope=openid",
                registration + "redirect-uri=" + provider.redirectUriTemplate());
    }

    private List<Map<String, Object>> sessionRows() {
        return app.getBean(JdbcClient.class).sql("SELECT * FROM profile_session").query().listOfRows();
    }

    /** One browser: it keeps cookies across the app's restarts and follows no redirect by itself. */
    private final class Browser {

        private final HttpClient http = HttpClient.newHttpClient();
        private final Map<String, String> cookies = new LinkedHashMap<>();
        private List<String> lastSetCookies = List.of();

        HttpResponse<String> send(String method, String url) throws Exception {
            URI uri = URI.create("http://127.0.0.1:" + app.getEnvironment().getProperty("local.server.port"))
                    .resolve(url);
            HttpRequest.Builder request = HttpRequest.newBuilder(uri)
                    .method(method, HttpRequest.BodyPublishers.noBody())
                    .header("X-XSRF-TOKEN", cookies.getOrDefault("XSRF-TOKEN", "none"));
            if (!cookies.isEmpty()) {
                request.header("Cookie", cookies.entrySet().stream()
                        .map(cookie -> cookie.getKey() + "=" + cookie.getValue())
                        .collect(Collectors.joining("; ")));
            }
            HttpResponse<String> response = http.send(request.build(), HttpResponse.BodyHandlers.ofString());
            lastSetCookies = response.headers().allValues("Set-Cookie");
            for (String header : lastSetCookies) {
                String[] pair = header.split(";", 2)[0].split("=", 2);
                cookies.put(pair[0], pair[1]);
            }
            return response;
        }

        Browser signIn() throws Exception {
            String authorize = send("GET", "/oauth2/authorization/fake").headers().firstValue("Location").orElseThrow();
            String callback = send("GET", authorize).headers().firstValue("Location").orElseThrow();
            assertThat(send("GET", callback).headers().firstValue("Location")).contains("/");
            return this;
        }

        int readProfile() throws Exception {
            return send("GET", "/api/profile").statusCode();
        }

        String session() {
            return cookies.get("FT_SESSION");
        }
    }

    @Test
    void aSignedInBrowserIsStillSignedInAfterARestart() throws Exception {
        Browser browser = new Browser().signIn();
        assertThat(browser.lastSetCookies)
                .as("the cookie outlives the browser, for the absolute limit")
                .anySatisfy(cookie -> assertThat(cookie)
                        .startsWith("FT_SESSION=").contains("Max-Age=2592000", "HttpOnly", "SameSite=Lax", "Path=/"));

        restart(true);

        assertThat(browser.readProfile()).isEqualTo(200);
        assertThat(browser.send("DELETE", "/api/profile/favorite?kind=route&itemKey=X").statusCode())
                .as("a write with its CSRF token").isEqualTo(204);
        browser.cookies.remove("XSRF-TOKEN");
        assertThat(browser.send("DELETE", "/api/profile/favorite?kind=route&itemKey=X").statusCode())
                .as("a write without one").isEqualTo(403);
    }

    @Test
    void theRowHoldsNoTokenAndNothingAboutThePerson() throws Exception {
        Browser browser = new Browser().signIn();

        Map<String, Object> row = sessionRows().getFirst();
        assertThat(row).containsOnlyKeys("id_hash", "profile_id", "created_at", "last_used_at");
        assertThat(row.toString()).doesNotContain(browser.session(), FakeOidcProvider.SUBJECT);

        Browser thief = new Browser();
        thief.cookies.put("FT_SESSION", (String) row.get("id_hash"));
        assertThat(thief.readProfile()).isEqualTo(401);
    }

    @Test
    void aSignOutHoldsAcrossARestartEvenForACopiedCookie() throws Exception {
        Browser browser = new Browser().signIn();
        Browser copy = new Browser();
        copy.cookies.putAll(browser.cookies);

        assertThat(browser.send("POST", "/api/auth/logout").statusCode()).isEqualTo(204);
        assertThat(sessionRows()).isEmpty();
        assertThat(copy.readProfile()).isEqualTo(401);

        restart(true);
        assertThat(copy.readProfile()).isEqualTo(401);
    }

    @Test
    void anAccountDeleteSignsOutEveryBrowser() throws Exception {
        Browser phone = new Browser().signIn();
        Browser laptop = new Browser().signIn();
        restart(true);
        assertThat(laptop.readProfile()).isEqualTo(200);

        assertThat(phone.send("DELETE", "/api/profile").statusCode()).isEqualTo(204);

        assertThat(sessionRows()).isEmpty();
        assertThat(laptop.readProfile()).isEqualTo(401);
    }

    @Test
    void aSignInNeverAdoptsTheSessionTheBrowserCameWith() throws Exception {
        Browser attacker = new Browser().signIn();
        Browser victim = new Browser();
        victim.cookies.put("FT_SESSION", attacker.session());

        victim.signIn();

        assertThat(victim.session()).isNotEqualTo(attacker.session());
        assertThat(victim.readProfile()).isEqualTo(200);
        assertThat(attacker.readProfile()).as("the planted session is ended").isEqualTo(401);
    }

    @Test
    void withSignInOffTheTableIsLeftAloneAndNoCookieIsSet() throws Exception {
        Browser browser = new Browser().signIn();
        List<Map<String, Object>> before = sessionRows();

        restart(false);

        assertThat(app.getBeanProvider(ProfileSessions.class).getIfAvailable()).isNull();
        assertThat(app.getBeanProvider(SessionCookie.class).getIfAvailable()).isNull();
        assertThat(browser.readProfile()).isEqualTo(503);
        assertThat(browser.lastSetCookies).isEmpty();
        assertThat(sessionRows()).isEqualTo(before);
    }
}
