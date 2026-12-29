package com.flighttracker.config;

import com.flighttracker.controller.ProfileController;
import com.flighttracker.controller.SignInClaimController;
import com.flighttracker.model.Profile;
import com.flighttracker.profile.AccountTag;
import com.flighttracker.profile.ProfileProperties;
import com.flighttracker.profile.SubjectHash;
import com.flighttracker.repository.ProfileRepository;
import org.junit.jupiter.api.AfterAll;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.SpringBootConfiguration;
import org.springframework.boot.autoconfigure.EnableAutoConfiguration;
import org.springframework.boot.context.properties.EnableConfigurationProperties;
import org.springframework.boot.jdbc.autoconfigure.DataSourceAutoConfiguration;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.context.annotation.Import;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.security.oauth2.client.OAuth2AuthorizedClient;
import org.springframework.security.oauth2.client.OAuth2AuthorizedClientService;
import org.springframework.test.context.DynamicPropertyRegistry;
import org.springframework.test.context.DynamicPropertySource;

import java.net.ServerSocket;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.util.Optional;

import static org.assertj.core.api.Assertions.assertThat;

/**
 * Design section9-hq #84 step 2(b): drive a real login round-trip against a
 * local fake OIDC provider through the app's own chain, and prove the things
 * the spike exists to settle — starting the flow sets no session (section9-hq
 * #404: the pending request is held outside the session, so an anonymous
 * visitor has no session to fix), a session cookie appears once the login
 * succeeds, and {@code GET /api/profile} answers 200 once signed in.
 *
 * <p>The whole flow is real HTTP on loopback: the app redirects to the
 * provider, the provider redirects back with a code, the app exchanges it
 * (server-to-server) and validates the signed {@code id_token}. Only the
 * provider is fake; the app is the real filter chain.
 */
@SpringBootTest(
        classes = OidcLoginRoundTripTest.MinimalApp.class,
        webEnvironment = SpringBootTest.WebEnvironment.DEFINED_PORT,
        properties = {
                "spring.main.banner-mode=off",
                "flighttracker.profile.enabled=true",
                "server.servlet.session.cookie.secure=false"
        })
class OidcLoginRoundTripTest {

    private static final int PORT = freePort();
    private static final FakeOidcProvider PROVIDER = startProvider();

    private static int freePort() {
        try (ServerSocket socket = new ServerSocket(0)) {
            return socket.getLocalPort();
        } catch (Exception ex) {
            throw new IllegalStateException("could not reserve a free port", ex);
        }
    }

    private static FakeOidcProvider startProvider() {
        try {
            return new FakeOidcProvider();
        } catch (Exception ex) {
            throw new IllegalStateException("could not start the fake OIDC provider", ex);
        }
    }

    @AfterAll
    static void stopProvider() {
        PROVIDER.close();
    }

    @SpringBootConfiguration
    @EnableAutoConfiguration(exclude = DataSourceAutoConfiguration.class)
    @EnableConfigurationProperties(ProfileProperties.class)
    @Import({ProfileSecurityConfig.class, ProfileController.class, SignInClaimController.class,
            ProfileStoreTestConfig.class})
    static class MinimalApp {
    }

    @DynamicPropertySource
    static void properties(DynamicPropertyRegistry registry) {
        registry.add("server.port", () -> PORT);
        registry.add("server.address", () -> "127.0.0.1");
        // The only registration that exists in this test is the fake provider; a real
        // deployment supplies google/github the same way (design §4).
        registry.add("spring.security.oauth2.client.provider.fake.issuer-uri", PROVIDER::issuer);
        registry.add("spring.security.oauth2.client.registration.fake.client-id", () -> FakeOidcProvider.CLIENT_ID);
        registry.add("spring.security.oauth2.client.registration.fake.client-secret", () -> FakeOidcProvider.CLIENT_SECRET);
        registry.add("spring.security.oauth2.client.registration.fake.scope", () -> "openid");
        registry.add("spring.security.oauth2.client.registration.fake.redirect-uri", PROVIDER::redirectUriTemplate);
    }

    @Autowired
    private JdbcClient jdbc;

    @Autowired
    private OAuth2AuthorizedClientService authorizedClients;

    @Autowired
    private ProfileRepository profiles;

    @Autowired
    private SubjectHash subjectHash;

    @Test
    void aRealLoginIssuesASessionAnswersTheProfileAndChangesTheSessionId() throws Exception {
        HttpClient client = HttpClient.newBuilder().followRedirects(HttpClient.Redirect.NEVER).build();

        // 1. The app starts the flow: a redirect to the provider, and NO session — the
        //    pending authorization request lives in a bounded store outside the session
        //    (section9-hq #404), so merely offering a sign-in never creates one.
        HttpResponse<Void> started = get(client, "http://127.0.0.1:" + PORT + "/oauth2/authorization/fake", null);
        assertThat(started.statusCode()).isEqualTo(302);
        assertThat(sessionCookie(started))
                .as("starting a login must create no session").isEmpty();
        String authorizeUrl = started.headers().firstValue("Location").orElseThrow();
        String binding = started.headers().allValues("Set-Cookie").stream()
                .filter(header -> header.startsWith(BoundedAuthorizationRequestRepository.COOKIE_NAME + "="))
                .findFirst().orElseThrow();
        assertThat(binding)
                .as("the start binds the pending request to this browser with a short-lived cookie")
                .contains("HttpOnly", "SameSite=Lax", "Path=/;", "Max-Age=600");

        // 2. The provider authenticates and redirects back to the app's callback.
        HttpResponse<Void> fromProvider = get(client, authorizeUrl, null);
        assertThat(fromProvider.statusCode()).isEqualTo(302);
        String callback = fromProvider.headers().firstValue("Location").orElseThrow();
        assertThat(callback).contains("/login/oauth2/code/fake");

        // 3. The app exchanges the code and signs the visitor in: a session is created
        //    only now, for the signed-in user.
        //    The callback carries the binding cookie the start set; the app clears it.
        HttpResponse<Void> loggedIn = get(client, callback, binding);
        assertThat(loggedIn.headers().allValues("Set-Cookie"))
                .as("the binding cookie is cleared once the callback consumes it")
                .anyMatch(header -> header.startsWith(BoundedAuthorizationRequestRepository.COOKIE_NAME + "=;")
                        && header.contains("Max-Age=0"));
        assertThat(loggedIn.statusCode()).isIn(200, 302);
        Optional<String> cookieAfter = sessionCookie(loggedIn);
        assertThat(cookieAfter).as("a session cookie after a successful login").isPresent();
        String sessionAfter = cookieAfter.orElseThrow();
        assertThat(sessionAfter).contains("HttpOnly");
        assertThat(loggedIn.headers().firstValue("Location"))
                .as("a completed login lands on the SPA by a relative redirect, never an absolute http URL")
                .contains("/");
        OAuth2AuthorizedClient kept = authorizedClients.loadAuthorizedClient("fake", FakeOidcProvider.SUBJECT);
        assertThat(kept)
                .as("the provider's access token is not kept after the login")
                .isNull();
        assertThat(csrfCookie(loggedIn))
                .as("the CSRF token rotated at login is still SameSite=Strict")
                .hasValueSatisfying(cookie -> assertThat(cookie).contains("SameSite=Strict"));

        // 4. The session reaches the profile, which reports the provider id, the
        //    account tag and the two lists of step 5a-2 (D4) -- empty here, no profile id, no subject.
        HttpResponse<String> profile = getBody(client, "http://127.0.0.1:" + PORT + "/api/profile", sessionAfter);
        assertThat(profile.statusCode()).isEqualTo(200);
        Profile row = profiles.findByProviderAndSubjectHash("fake", subjectHash.of("fake", FakeOidcProvider.SUBJECT))
                .orElseThrow();
        assertThat(profile.body()).isEqualTo("{\"provider\":\"fake\",\"account\":\"" + AccountTag.of(row)
                + "\",\"favorites\":[],\"watched\":[]}");
        assertThat(profile.body()).doesNotContain(row.id());
    }

    @Test
    void aCallbackLandingInAnotherBrowserSignsNobodyIn() throws Exception {
        // Login CSRF: one browser starts a login and completes it at the provider, then the
        // callback URL (code and state) is opened in a different browser, without the
        // cookie the start set. That browser must not be signed in to the first one's account.
        HttpClient starter = HttpClient.newBuilder().followRedirects(HttpClient.Redirect.NEVER).build();
        HttpResponse<Void> started = get(starter, "http://127.0.0.1:" + PORT + "/oauth2/authorization/fake", null);
        assertThat(started.statusCode()).isEqualTo(302);
        HttpResponse<Void> fromProvider = get(starter, started.headers().firstValue("Location").orElseThrow(), null);
        String callback = fromProvider.headers().firstValue("Location").orElseThrow();

        HttpClient otherBrowser = HttpClient.newBuilder().followRedirects(HttpClient.Redirect.NEVER).build();
        HttpResponse<Void> refused = get(otherBrowser, callback, null);
        assertThat(refused.statusCode()).isEqualTo(302);
        assertThat(refused.headers().firstValue("Location")).contains("/?error");
        assertThat(sessionCookie(refused)).as("nobody is signed in").isEmpty();
    }

    private static HttpResponse<String> getBody(HttpClient client, String url, String cookie) throws Exception {
        HttpRequest.Builder request = HttpRequest.newBuilder(URI.create(url)).GET();
        if (cookie != null) {
            request.header("Cookie", cookie.split(";", 2)[0]);
        }
        return client.send(request.build(), HttpResponse.BodyHandlers.ofString());
    }

    private static HttpResponse<Void> get(HttpClient client, String url, String cookie) throws Exception {
        HttpRequest.Builder request = HttpRequest.newBuilder(URI.create(url)).GET();
        if (cookie != null) {
            request.header("Cookie", cookie.split(";", 2)[0]);
        }
        return client.send(request.build(), HttpResponse.BodyHandlers.discarding());
    }

    @Test
    void aSecondLoginReplacesTheSessionTheBrowserCameWith() throws Exception {
        String first = sessionCookie(logIn(null)).orElseThrow();
        String second = sessionCookie(logIn(first)).orElseThrow();

        assertThat(profileStatus(second)).isEqualTo(200);
        assertThat(profileStatus(first)).as("the replaced session is ended").isEqualTo(401);
    }

    @Test
    void aLoginThatCannotBeStoredKeepsTheSessionTheBrowserCameWith() throws Exception {
        String first = sessionCookie(logIn(null)).orElseThrow();
        jdbc.sql("""
                CREATE TRIGGER refuse_sessions BEFORE INSERT ON profile_session
                BEGIN SELECT RAISE(ABORT, 'refused by the test'); END
                """).update();
        try {
            HttpResponse<Void> failed = logIn(first);
            assertThat(failed.headers().firstValue("Location")).contains("/?error");
            assertThat(sessionCookie(failed)).as("the browser's cookie is left alone").isEmpty();
        } finally {
            jdbc.sql("DROP TRIGGER refuse_sessions").update();
        }
        assertThat(profileStatus(first)).isEqualTo(200);
    }

    /** A whole login in a browser that may already hold a session; the answer to the callback. */
    private static HttpResponse<Void> logIn(String session) throws Exception {
        HttpClient client = HttpClient.newBuilder().followRedirects(HttpClient.Redirect.NEVER).build();
        HttpResponse<Void> started = get(client, "http://127.0.0.1:" + PORT + "/oauth2/authorization/fake", session);
        String binding = started.headers().allValues("Set-Cookie").stream()
                .filter(header -> header.startsWith(BoundedAuthorizationRequestRepository.COOKIE_NAME + "="))
                .findFirst().orElseThrow().split(";", 2)[0];
        HttpResponse<Void> fromProvider = get(client, started.headers().firstValue("Location").orElseThrow(), null);
        HttpRequest callback = HttpRequest
                .newBuilder(URI.create(fromProvider.headers().firstValue("Location").orElseThrow()))
                .header("Cookie", session == null ? binding : binding + "; " + session.split(";", 2)[0])
                .GET().build();
        return client.send(callback, HttpResponse.BodyHandlers.discarding());
    }

    private static int profileStatus(String session) throws Exception {
        return getBody(HttpClient.newHttpClient(), "http://127.0.0.1:" + PORT + "/api/profile", session).statusCode();
    }

    /** The XSRF-TOKEN Set-Cookie that carries a token (not the clearing one), if one was set. */
    private static Optional<String> csrfCookie(HttpResponse<?> response) {
        return response.headers().allValues("Set-Cookie").stream()
                .filter(header -> header.startsWith("XSRF-TOKEN=") && !header.startsWith("XSRF-TOKEN=;"))
                .findFirst();
    }

    /** The FT_SESSION Set-Cookie (name, value and attributes), if one was set. */
    private static Optional<String> sessionCookie(HttpResponse<?> response) {
        return response.headers().allValues("Set-Cookie").stream()
                .filter(header -> header.startsWith("FT_SESSION="))
                .findFirst();
    }

    @Test
    void aHomeScreenSignInThatFinishesInAnotherBrowserIsClaimedWithItsCode() throws Exception {
        String binding = startInApp();
        HttpResponse<String> page = finishElsewhere();
        String code = codeOn(page);

        assertThat(page.headers().firstValue("Content-Type").orElseThrow()).startsWith("text/html");
        assertThat(sessionCookie(page)).as("the other browser is not signed in").isEmpty();

        assertThat(claim(binding, "00000000".equals(code) ? "11111111" : "00000000").statusCode()).isEqualTo(400);
        assertThat(claim(null, code).statusCode()).as("the code without the cookie").isEqualTo(410);

        HttpResponse<Void> claimed = claim(binding, code.substring(0, 4) + " " + code.substring(4));
        assertThat(claimed.statusCode()).isEqualTo(204);
        String session = sessionCookie(claimed).orElseThrow();
        assertThat(profileStatus(session)).isEqualTo(200);
        assertThat(claimed.headers().allValues("Set-Cookie"))
                .as("the binding cookie and the old CSRF token are gone")
                .anyMatch(header -> header.startsWith(BoundedAuthorizationRequestRepository.COOKIE_NAME + "=;"))
                .anyMatch(header -> header.startsWith("XSRF-TOKEN=;"));

        assertThat(claim(binding, code).statusCode()).as("a code works once").isEqualTo(410);
    }

    @Test
    void aHomeScreenSignInThatComesBackToTheAppNeedsNoCode() throws Exception {
        String binding = startInApp();
        HttpResponse<Void> back = get(HttpClient.newHttpClient(), callback, binding);
        assertThat(back.statusCode()).isEqualTo(302);
        assertThat(back.headers().firstValue("Location")).contains("/");
        assertThat(profileStatus(sessionCookie(back).orElseThrow())).isEqualTo(200);
    }

    @Test
    void aClaimReplacesTheSessionTheAppCameWith() throws Exception {
        String before = sessionCookie(logIn(null)).orElseThrow();
        String binding = startInApp();
        String code = codeOn(finishElsewhere());

        HttpResponse<Void> claimed = claim(binding + "; " + before.split(";", 2)[0], code);
        assertThat(profileStatus(sessionCookie(claimed).orElseThrow())).isEqualTo(200);
        assertThat(profileStatus(before)).isEqualTo(401);
    }

    @Test
    void aClaimWithoutTheCsrfTokenIsRefused() throws Exception {
        String binding = startInApp();
        String code = codeOn(finishElsewhere());
        HttpRequest bare = HttpRequest.newBuilder(URI.create("http://127.0.0.1:" + PORT + "/api/auth/claim"))
                .header("Content-Type", "application/json").header("Cookie", binding)
                .POST(HttpRequest.BodyPublishers.ofString("{\"code\":\"" + code + "\"}")).build();
        HttpResponse<Void> refused = HttpClient.newHttpClient().send(bare, HttpResponse.BodyHandlers.discarding());
        assertThat(refused.statusCode()).isEqualTo(403);
        assertThat(sessionCookie(refused)).isEmpty();
    }

    /** Where the provider sent the browser back to, from the last {@link #startInApp}. */
    private String callback;

    /** Starts a sign-in as the home-screen app does; its binding cookie. */
    private String startInApp() throws Exception {
        HttpClient app = HttpClient.newBuilder().followRedirects(HttpClient.Redirect.NEVER).build();
        HttpResponse<Void> started = get(app, "http://127.0.0.1:" + PORT + "/oauth2/authorization/fake?app", null);
        callback = get(app, started.headers().firstValue("Location").orElseThrow(), null)
                .headers().firstValue("Location").orElseThrow();
        return started.headers().allValues("Set-Cookie").stream()
                .filter(header -> header.startsWith(BoundedAuthorizationRequestRepository.COOKIE_NAME + "="))
                .findFirst().orElseThrow().split(";", 2)[0];
    }

    private HttpResponse<String> finishElsewhere() throws Exception {
        HttpResponse<String> page = getBody(HttpClient.newHttpClient(), callback, null);
        assertThat(page.statusCode()).isEqualTo(200);
        return page;
    }

    private static String codeOn(HttpResponse<String> page) {
        var shown = java.util.regex.Pattern.compile("class=\"code\">(\\d{4}) (\\d{4})<").matcher(page.body());
        assertThat(shown.find()).as("a code on the page").isTrue();
        return shown.group(1) + shown.group(2);
    }

    private static HttpResponse<Void> claim(String cookies, String code) throws Exception {
        String token = "11111111-2222-3333-4444-555555555555";
        HttpRequest request = HttpRequest.newBuilder(URI.create("http://127.0.0.1:" + PORT + "/api/auth/claim"))
                .header("Content-Type", "application/json")
                .header("X-XSRF-TOKEN", token)
                .header("Cookie", "XSRF-TOKEN=" + token + (cookies == null ? "" : "; " + cookies))
                .POST(HttpRequest.BodyPublishers.ofString("{\"code\":\"" + code + "\"}")).build();
        return HttpClient.newHttpClient().send(request, HttpResponse.BodyHandlers.discarding());
    }
}
