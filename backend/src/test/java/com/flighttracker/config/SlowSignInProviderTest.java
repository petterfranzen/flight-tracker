package com.flighttracker.config;

import com.flighttracker.controller.ProfileController;
import org.junit.jupiter.api.AfterAll;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.ValueSource;
import org.springframework.boot.SpringBootConfiguration;
import org.springframework.boot.autoconfigure.EnableAutoConfiguration;
import org.springframework.boot.jdbc.autoconfigure.DataSourceAutoConfiguration;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.boot.web.servlet.FilterRegistrationBean;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.context.annotation.Import;
import org.springframework.test.context.DynamicPropertyRegistry;
import org.springframework.test.context.DynamicPropertySource;

import java.io.IOException;
import java.net.InetAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.charset.StandardCharsets;
import java.time.Duration;

import static org.assertj.core.api.Assertions.assertThat;

/**
 * A provider that accepts a call and then does not finish answering must not keep the
 * visitor's request, and its thread, waiting: every call of a sign-in callback gives up
 * within seconds and the login fails as {@code /?error}. Real HTTP through the app's own
 * chain, one registration per call that stalls.
 */
@SpringBootTest(
        classes = SlowSignInProviderTest.MinimalApp.class,
        webEnvironment = SpringBootTest.WebEnvironment.DEFINED_PORT,
        properties = {
                "spring.main.banner-mode=off",
                "flighttracker.profile.enabled=true",
                "server.servlet.session.cookie.secure=false",
                // Only the registrations below, whatever the environment holds.
                "flighttracker.oauth.google.client-id=",
                "flighttracker.oauth.github.client-id="
        })
class SlowSignInProviderTest {

    /** The timeout, and room for a busy machine; well under the 30 s or more of the defaults. */
    private static final Duration PATIENCE = SignInProviderCalls.READ_TIMEOUT.plusSeconds(10);

    private static final int PORT = freePort();
    private static final FakeOidcProvider PROVIDER = startProvider();
    /** One that accepts and never answers, and one that sends its headers, then a byte a second. */
    private static final ServerSocket SILENT = stall(false);
    private static final ServerSocket TRICKLING = stall(true);

    @SpringBootConfiguration
    @EnableAutoConfiguration(exclude = DataSourceAutoConfiguration.class)
    @Import({ProfileSecurityConfig.class, OAuthClientConfig.class, ProfileController.class, ProfileStoreTestConfig.class})
    static class MinimalApp {
    }

    @DynamicPropertySource
    static void properties(DynamicPropertyRegistry registry) {
        registry.add("server.port", () -> PORT);
        registry.add("server.address", () -> "127.0.0.1");
        register(registry, "silent-token", "openid", url(SILENT), PROVIDER.issuer() + "/jwks", url(SILENT));
        register(registry, "trickling-token", "openid", url(TRICKLING), PROVIDER.issuer() + "/jwks", url(SILENT));
        register(registry, "silent-keys", "openid", PROVIDER.issuer() + "/token", url(SILENT), url(SILENT));
        register(registry, "silent-user", "read", PROVIDER.issuer() + "/token", url(SILENT), url(SILENT));
    }

    private static void register(DynamicPropertyRegistry registry, String id, String scope,
                                 String tokenUri, String keysUri, String userUri) {
        String provider = "spring.security.oauth2.client.provider." + id;
        registry.add(provider + ".authorization-uri", () -> PROVIDER.issuer() + "/authorize");
        registry.add(provider + ".token-uri", () -> tokenUri);
        registry.add(provider + ".jwk-set-uri", () -> keysUri);
        registry.add(provider + ".user-info-uri", () -> userUri);
        registry.add(provider + ".user-name-attribute", () -> "id");
        String registration = "spring.security.oauth2.client.registration." + id;
        registry.add(registration + ".client-id", () -> FakeOidcProvider.CLIENT_ID);
        registry.add(registration + ".client-secret", () -> FakeOidcProvider.CLIENT_SECRET);
        registry.add(registration + ".authorization-grant-type", () -> "authorization_code");
        registry.add(registration + ".scope", () -> scope);
        registry.add(registration + ".redirect-uri", PROVIDER::redirectUriTemplate);
    }

    @Autowired
    private FilterRegistrationBean<SignInCallbackLimitFilter> callbackLimit;

    @ParameterizedTest
    @ValueSource(strings = {"silent-token", "trickling-token", "silent-keys", "silent-user"})
    void aStalledProviderCallFailsTheLoginWithinSeconds(String registration) throws Exception {
        HttpClient browser = HttpClient.newHttpClient();
        HttpResponse<Void> started = get(browser, "http://127.0.0.1:" + PORT + "/oauth2/authorization/" + registration, null);
        String binding = started.headers().allValues("Set-Cookie").stream()
                .filter(cookie -> cookie.startsWith(BoundedAuthorizationRequestRepository.COOKIE_NAME + "="))
                .findFirst().orElseThrow().split(";", 2)[0];
        HttpResponse<Void> fromProvider = get(browser, location(started), null);

        // The request's own timeout is the assertion: the default clients are still waiting then.
        HttpResponse<Void> failed = get(browser, location(fromProvider), binding);

        assertThat(failed.statusCode()).isEqualTo(302);
        assertThat(location(failed)).isEqualTo("/?error");
    }

    @Test
    void theCallbackLimitCoversTheCallbackAheadOfTheSecurityChain() {
        assertThat(callbackLimit.getUrlPatterns()).containsExactly("/login/oauth2/code/*");
        assertThat(callbackLimit.getOrder()).isLessThan(-100);
    }

    private static HttpResponse<Void> get(HttpClient client, String url, String cookie) throws Exception {
        HttpRequest.Builder request = HttpRequest.newBuilder(URI.create(url)).timeout(PATIENCE).GET();
        if (cookie != null) {
            request.header("Cookie", cookie);
        }
        return client.send(request.build(), HttpResponse.BodyHandlers.discarding());
    }

    private static String location(HttpResponse<?> response) {
        return response.headers().firstValue("Location").orElseThrow();
    }

    private static String url(ServerSocket server) {
        return "http://127.0.0.1:" + server.getLocalPort() + "/";
    }

    private static ServerSocket stall(boolean trickle) {
        try {
            ServerSocket server = new ServerSocket(0, 50, InetAddress.getLoopbackAddress());
            Thread.ofVirtual().start(() -> {
                while (!server.isClosed()) {
                    try {
                        Socket socket = server.accept();
                        if (trickle) {
                            Thread.ofVirtual().start(() -> trickle(socket));
                        }
                    } catch (IOException e) {
                        return; // closed: the test is over
                    }
                }
            });
            return server;
        } catch (IOException e) {
            throw new IllegalStateException("could not start the stalling server", e);
        }
    }

    private static void trickle(Socket socket) {
        try (socket) {
            socket.getOutputStream().write(("HTTP/1.1 200 OK\r\nContent-Type: application/json\r\n"
                    + "Content-Length: 100000\r\n\r\n{").getBytes(StandardCharsets.US_ASCII));
            while (true) {
                Thread.sleep(1_000);
                socket.getOutputStream().write(' ');
            }
        } catch (IOException | InterruptedException e) {
            // the caller gave up, as it should
        }
    }

    private static int freePort() {
        try (ServerSocket socket = new ServerSocket(0)) {
            return socket.getLocalPort();
        } catch (IOException e) {
            throw new IllegalStateException("could not reserve a free port", e);
        }
    }

    private static FakeOidcProvider startProvider() {
        try {
            return new FakeOidcProvider();
        } catch (Exception e) {
            throw new IllegalStateException("could not start the fake OIDC provider", e);
        }
    }

    @AfterAll
    static void stop() throws IOException {
        PROVIDER.close();
        SILENT.close();
        TRICKLING.close();
    }
}
