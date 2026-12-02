package com.flighttracker.config;

import com.flighttracker.controller.ProfileController;
import com.flighttracker.controller.SignInHandoffController;
import com.flighttracker.profile.ProfileProperties;
import com.flighttracker.profile.ProfileReader;
import com.flighttracker.profile.ProfileSnapshot;
import org.junit.jupiter.api.AfterAll;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.SpringBootConfiguration;
import org.springframework.boot.autoconfigure.EnableAutoConfiguration;
import org.springframework.boot.context.properties.EnableConfigurationProperties;
import org.springframework.boot.jdbc.autoconfigure.DataSourceAutoConfiguration;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Import;
import org.springframework.security.oauth2.client.OAuth2AuthorizedClient;
import org.springframework.security.oauth2.client.OAuth2AuthorizedClientService;
import org.springframework.test.context.DynamicPropertyRegistry;
import org.springframework.test.context.DynamicPropertySource;

import java.net.ServerSocket;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.util.List;
import java.util.Optional;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.when;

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
    @Import({ProfileSecurityConfig.class, ProfileController.class, SignInHandoffController.class})
    static class MinimalApp {

        /**
         * This test is the login round-trip, not the read: the endpoint's own read
         * against real rows is pinned in {@link ProfileReadMockMvcTest}, so here it
         * is stubbed, echoing the provider the controller extracted from the session.
         */
        @Bean
        ProfileReader profileReader() {
            ProfileReader reader = mock(ProfileReader.class);
            when(reader.read(anyString(), anyString()))
                    .thenAnswer(call -> new ProfileSnapshot(call.getArgument(0), List.of(), List.of()));
            return reader;
        }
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
    private OAuth2AuthorizedClientService authorizedClients;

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
                .contains("HttpOnly", "SameSite=Lax", "Path=/login/oauth2/code", "Max-Age=600");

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

        // 4. The session reaches the profile, which reports the provider id and the
        //    two lists of step 5a-2 (D4) -- empty here, no profile id, no subject.
        HttpResponse<String> profile = getBody(client, "http://127.0.0.1:" + PORT + "/api/profile", sessionAfter);
        assertThat(profile.statusCode()).isEqualTo(200);
        assertThat(profile.body()).isEqualTo("{\"provider\":\"fake\",\"favorites\":[],\"watched\":[]}");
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

    // --- Sign-in handoff (section9-hq #485) ---------------------------------------------

    private static final String BASE = "http://127.0.0.1:";

    /** The app's handoff: its id and the FT_HANDOFF Set-Cookie the start answered with. */
    private record Handoff(String id, String cookie) {
    }

    private static Handoff startHandoff(HttpClient app) throws Exception {
        HttpResponse<String> started = post(app, BASE + PORT + "/api/auth/start", null);
        assertThat(started.statusCode()).isEqualTo(200);
        assertThat(sessionCookie(started)).as("starting a handoff creates no session").isEmpty();
        Matcher id = Pattern.compile("\\{\"handoff\":\"([A-Za-z0-9_-]+)\"}").matcher(started.body());
        assertThat(id.matches()).as(started.body()).isTrue();
        String cookie = setCookie(started, SignInHandoffStore.INSECURE_COOKIE_NAME).orElseThrow();
        assertThat(cookie).contains("HttpOnly", "SameSite=Strict", "Path=/", "Max-Age=300");
        assertThat(cookie).as("the cookie carries a secret beyond the id").startsWith(SignInHandoffStore.INSECURE_COOKIE_NAME + "=" + id.group(1) + ".");
        return new Handoff(id.group(1), cookie);
    }

    /** Starts the login in the app with {@code ?handoff=}, completes it at the provider, returns the start and the callback. */
    private static String[] loginWithHandoff(HttpClient app, String handoffId, String handoffCookie) throws Exception {
        HttpResponse<Void> started = get(app,
                BASE + PORT + "/oauth2/authorization/fake?handoff=" + handoffId, handoffCookie);
        assertThat(started.statusCode()).isEqualTo(302);
        assertThat(sessionCookie(started)).isEmpty();
        String binding = setCookie(started, BoundedAuthorizationRequestRepository.COOKIE_NAME).orElseThrow();
        HttpResponse<Void> fromProvider = get(app, started.headers().firstValue("Location").orElseThrow(), null);
        return new String[] {binding, fromProvider.headers().firstValue("Location").orElseThrow()};
    }

    @Test
    void aHandoffCallbackInAnotherContextCompletesTheHandoffAndOnlyTheAppsClaimSignsIn() throws Exception {
        HttpClient app = HttpClient.newBuilder().followRedirects(HttpClient.Redirect.NEVER).build();
        Handoff handoff = startHandoff(app);
        String callback = loginWithHandoff(app, handoff.id(), handoff.cookie())[1];

        // The callback lands in a Safari sheet: no FT_OAUTH_BIND, no FT_HANDOFF.
        HttpClient sheet = HttpClient.newBuilder().followRedirects(HttpClient.Redirect.NEVER).build();
        HttpResponse<String> done = getBody(sheet, callback, null);
        assertThat(done.statusCode()).isEqualTo(200);
        assertThat(done.body()).contains("Signed in. Go back to the app.");
        assertThat(done.headers().firstValue("Content-Type")).hasValueSatisfying(type -> assertThat(type).startsWith("text/html"));
        assertThat(sessionCookie(done)).as("the other context is not signed in").isEmpty();

        // The claim signs the app in, clears the handoff cookie and rotates the CSRF token
        // exactly as a login does: the old XSRF-TOKEN is cleared and a new one set.
        String oldCsrf = csrfCookie(post(app, BASE + PORT + "/api/auth/claim", null)).orElseThrow().split(";", 2)[0];
        HttpResponse<String> claimed = postWithCookies(app, BASE + PORT + "/api/auth/claim",
                handoff.cookie().split(";", 2)[0] + "; " + oldCsrf);
        assertThat(claimed.statusCode()).isEqualTo(204);
        assertThat(claimed.headers().allValues("Set-Cookie"))
                .as("the old CSRF token is cleared")
                .anyMatch(header -> header.startsWith("XSRF-TOKEN=;"));
        assertThat(csrfCookie(claimed))
                .as("a fresh CSRF token, still SameSite=Strict")
                .hasValueSatisfying(cookie -> {
                    assertThat(cookie.split(";", 2)[0]).isNotEqualTo(oldCsrf);
                    assertThat(cookie).contains("SameSite=Strict");
                });
        String session = sessionCookie(claimed).orElseThrow();
        assertThat(setCookie(claimed, SignInHandoffStore.INSECURE_COOKIE_NAME))
                .hasValueSatisfying(cleared -> assertThat(cleared).contains("Max-Age=0"));
        HttpResponse<String> profile = getBody(app, BASE + PORT + "/api/profile", session);
        assertThat(profile.statusCode()).isEqualTo(200);
        assertThat(profile.body()).contains("\"provider\":\"fake\"");

        // Claimed once: a replay of the same cookie gets nothing.
        HttpResponse<String> again = post(app, BASE + PORT + "/api/auth/claim", handoff.cookie());
        assertThat(again.statusCode()).isEqualTo(204);
        assertThat(sessionCookie(again)).isEmpty();
        assertThat(setCookie(again, SignInHandoffStore.INSECURE_COOKIE_NAME)).isEmpty();
    }

    @Test
    void aHandoffCallbackWithTheBindingCookieSignsInAsBefore() throws Exception {
        HttpClient app = HttpClient.newBuilder().followRedirects(HttpClient.Redirect.NEVER).build();
        Handoff handoff = startHandoff(app);
        String[] login = loginWithHandoff(app, handoff.id(), handoff.cookie());

        HttpResponse<Void> loggedIn = get(app, login[1], login[0]);
        assertThat(loggedIn.statusCode()).isEqualTo(302);
        assertThat(loggedIn.headers().firstValue("Location")).contains("/");
        assertThat(sessionCookie(loggedIn)).as("the context that started the login is signed in").isPresent();

        HttpResponse<String> claimed = post(app, BASE + PORT + "/api/auth/claim", handoff.cookie());
        assertThat(claimed.statusCode()).isEqualTo(204);
        assertThat(sessionCookie(claimed)).as("the handoff was never completed: nothing to claim").isEmpty();
    }

    @Test
    void aHandoffIdWithoutItsSecretIsUseless() throws Exception {
        // Login CSRF: the attacker learns the victim's handoff id and starts their own login
        // with it, then finishes that login in a context without the binding cookie.
        HttpClient victim = HttpClient.newBuilder().followRedirects(HttpClient.Redirect.NEVER).build();
        Handoff handoff = startHandoff(victim);

        HttpClient attacker = HttpClient.newBuilder().followRedirects(HttpClient.Redirect.NEVER).build();
        String callback = loginWithHandoff(attacker, handoff.id(), null)[1];
        HttpResponse<Void> refused = get(HttpClient.newBuilder().followRedirects(HttpClient.Redirect.NEVER).build(),
                callback, null);
        assertThat(refused.statusCode()).isEqualTo(302);
        assertThat(refused.headers().firstValue("Location")).contains("/?error");
        assertThat(sessionCookie(refused)).isEmpty();

        HttpResponse<String> claimed = post(victim, BASE + PORT + "/api/auth/claim", handoff.cookie());
        assertThat(claimed.statusCode()).isEqualTo(204);
        assertThat(sessionCookie(claimed)).as("the victim's app claims nothing").isEmpty();
    }

    @Test
    void aClaimWithoutTheCookieIsABare204() throws Exception {
        HttpClient app = HttpClient.newBuilder().followRedirects(HttpClient.Redirect.NEVER).build();
        HttpResponse<String> claimed = post(app, BASE + PORT + "/api/auth/claim", null);
        assertThat(claimed.statusCode()).isEqualTo(204);
        assertThat(sessionCookie(claimed)).isEmpty();
        assertThat(setCookie(claimed, SignInHandoffStore.INSECURE_COOKIE_NAME)).isEmpty();
    }

    private static HttpResponse<String> post(HttpClient client, String url, String cookie) throws Exception {
        HttpRequest.Builder request = HttpRequest.newBuilder(URI.create(url)).POST(HttpRequest.BodyPublishers.noBody());
        if (cookie != null) {
            request.header("Cookie", cookie.split(";", 2)[0]);
        }
        return client.send(request.build(), HttpResponse.BodyHandlers.ofString());
    }

    private static HttpResponse<String> postWithCookies(HttpClient client, String url, String cookieHeader)
            throws Exception {
        return client.send(HttpRequest.newBuilder(URI.create(url)).POST(HttpRequest.BodyPublishers.noBody())
                .header("Cookie", cookieHeader).build(), HttpResponse.BodyHandlers.ofString());
    }

    /** The Set-Cookie for {@code name}, if one was set. */
    private static Optional<String> setCookie(HttpResponse<?> response, String name) {
        return response.headers().allValues("Set-Cookie").stream()
                .filter(header -> header.startsWith(name + "="))
                .findFirst();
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

}
