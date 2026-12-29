package com.flighttracker.service;

import com.flighttracker.service.RateLimitPruningTest.MutableClock;
import jakarta.servlet.FilterChain;
import org.junit.jupiter.api.Test;
import org.springframework.boot.test.context.runner.ApplicationContextRunner;
import org.springframework.mock.web.MockHttpServletRequest;
import org.springframework.mock.web.MockHttpServletResponse;

import java.time.Clock;
import java.time.Duration;
import java.util.List;
import java.util.concurrent.atomic.AtomicInteger;

import static org.assertj.core.api.Assertions.assertThat;

/**
 * Social login step 5c-4: {@link LoginRateLimitFilter} caps the OAuth authorization
 * and callback paths per client key (20 a minute, 300 a day), answers {@code 429}
 * with the generic error body, leaves every other path alone, keeps no raw IP and
 * forgets idle keys — and does not exist with the profile flag off.
 */
class LoginRateLimitFilterTest {

    private static final String AUTHORIZE = "/oauth2/authorization/google";
    private static final String PEPPER = "login-rate-limit-test-pepper-0123456789";
    private static final String CALLBACK = "/login/oauth2/code/google";

    private final MutableClock clock = new MutableClock();
    private final AtomicInteger reached = new AtomicInteger();
    private final FilterChain chain = (request, response) -> reached.incrementAndGet();

    private LoginRateLimitFilter filter(boolean trustLocal) {
        return new LoginRateLimitFilter(new ClientIpResolver("127.0.0.1,::1"), 20, 300, trustLocal, PEPPER, clock);
    }

    private MockHttpServletResponse hit(LoginRateLimitFilter filter, String path, String ip) throws Exception {
        MockHttpServletRequest request = new MockHttpServletRequest("GET", path);
        request.setRemoteAddr(ip);
        MockHttpServletResponse response = new MockHttpServletResponse();
        filter.doFilter(request, response, chain);
        return response;
    }

    @Test
    void the21stLoginRequestInAMinuteIsRefusedWithTheGenericBody() throws Exception {
        LoginRateLimitFilter filter = filter(false);
        for (int i = 0; i < 20; i++) {
            String path = List.of(AUTHORIZE, CALLBACK, "/api/auth/claim").get(i % 3); // they share one budget
            assertThat(hit(filter, path, "203.0.113.9").getStatus()).isEqualTo(200);
        }
        MockHttpServletResponse refused = hit(filter, AUTHORIZE, "203.0.113.9");
        assertThat(refused.getStatus()).isEqualTo(429);
        assertThat(refused.getContentType()).startsWith("application/json");
        assertThat(refused.getContentAsString()).isEqualTo("{\"error\":\"Too Many Requests\"}");
        assertThat(refused.getHeader("Cache-Control")).isEqualTo("no-store");
        assertThat(reached).as("the refused request never reached the chain").hasValue(20);

        assertThat(hit(filter, AUTHORIZE, "198.51.100.7").getStatus()).as("another client is unaffected").isEqualTo(200);

        clock.advance(Duration.ofSeconds(61));
        assertThat(hit(filter, AUTHORIZE, "203.0.113.9").getStatus()).as("a new minute").isEqualTo(200);
    }

    @Test
    void theDailyCapHoldsAcrossMinutes() throws Exception {
        LoginRateLimitFilter filter = filter(false);
        for (int i = 0; i < 300; i++) {
            if (i % 20 == 0) clock.advance(Duration.ofSeconds(61));
            assertThat(hit(filter, CALLBACK, "203.0.113.9").getStatus()).isEqualTo(200);
        }
        clock.advance(Duration.ofSeconds(61));
        assertThat(hit(filter, CALLBACK, "203.0.113.9").getStatus()).isEqualTo(429);

        clock.advance(Duration.ofDays(1));
        assertThat(hit(filter, CALLBACK, "203.0.113.9").getStatus()).as("the day has rolled").isEqualTo(200);
    }

    @Test
    void oneIpv6Slash64IsOneClient() throws Exception {
        LoginRateLimitFilter filter = filter(false);
        for (int i = 0; i < 20; i++) {
            assertThat(hit(filter, AUTHORIZE, "2001:db8:1:2::" + Integer.toHexString(i + 1)).getStatus()).isEqualTo(200);
        }
        assertThat(hit(filter, AUTHORIZE, "2001:db8:1:2::ffff").getStatus()).isEqualTo(429);
    }

    @Test
    void otherPathsAreNeverCountedOrLimited() throws Exception {
        LoginRateLimitFilter filter = filter(false);
        for (int i = 0; i < 50; i++) {
            assertThat(hit(filter, "/api/profile", "203.0.113.9").getStatus()).isEqualTo(200);
            assertThat(hit(filter, "/api/flights/live", "203.0.113.9").getStatus()).isEqualTo(200);
            assertThat(hit(filter, "/login", "203.0.113.9").getStatus()).isEqualTo(200);
        }
        assertThat(filter.trackedKeys()).isZero();
    }

    @Test
    void localCallersAreExemptOnlyWithTrustLocal() throws Exception {
        LoginRateLimitFilter trusting = filter(true);
        for (int i = 0; i < 30; i++) assertThat(hit(trusting, AUTHORIZE, "127.0.0.1").getStatus()).isEqualTo(200);

        LoginRateLimitFilter strict = filter(false);
        for (int i = 0; i < 20; i++) hit(strict, AUTHORIZE, "127.0.0.1");
        assertThat(hit(strict, AUTHORIZE, "127.0.0.1").getStatus()).isEqualTo(429);
    }

    @Test
    void idleKeysArePrunedAndRefusalsAreNotRetained() throws Exception {
        LoginRateLimitFilter filter = filter(false);
        for (int i = 0; i < 500; i++) hit(filter, AUTHORIZE, "198.51.100." + (i % 250));
        assertThat(filter.trackedKeys()).isEqualTo(250);

        clock.advance(Duration.ofHours(23));
        hit(filter, AUTHORIZE, "203.0.113.9"); // recent; also triggers a due sweep
        assertThat(filter.trackedKeys()).as("nothing is old enough yet").isEqualTo(251);

        clock.advance(Duration.ofHours(2));
        hit(filter, CALLBACK, "203.0.113.9"); // the request path sweeps once the interval is due
        assertThat(filter.trackedKeys()).isEqualTo(1);

        LoginRateLimitFilter refusing = new LoginRateLimitFilter(
                new ClientIpResolver("127.0.0.1,::1"), 20, 0, false, PEPPER, clock);
        for (int i = 0; i < 100; i++) assertThat(hit(refusing, AUTHORIZE, "198.51.100." + i).getStatus()).isEqualTo(429);
        assertThat(refusing.trackedKeys()).isZero();
    }

    @Test
    void runsAheadOfTheSecurityChain() {
        assertThat(filter(false).getOrder()).as("Spring Security's chain is registered at -100").isLessThan(-100);
    }

    private final ApplicationContextRunner context = new ApplicationContextRunner()
            .withBean(ClientIpResolver.class, () -> new ClientIpResolver("127.0.0.1,::1"))
            .withBean(Clock.class, Clock::systemUTC)
            .withUserConfiguration(LoginRateLimitFilter.class);

    @Test
    void flagOffInstallsNothing() {
        context.run(ctx -> assertThat(ctx).doesNotHaveBean(LoginRateLimitFilter.class));
        context.withPropertyValues("flighttracker.profile.enabled=false")
                .run(ctx -> assertThat(ctx).doesNotHaveBean(LoginRateLimitFilter.class));
    }

    @Test
    void flagOnInstallsTheFilter() {
        context.withPropertyValues("flighttracker.profile.enabled=true",
                        "flighttracker.rate-limit.ip-hash-pepper=" + PEPPER)
                .run(ctx -> assertThat(ctx).hasSingleBean(LoginRateLimitFilter.class));
    }

    @Test
    void flagOnWithAMissingOrShortPepperStopsTheStartUpNamingTheSetting() {
        for (String pepper : new String[] {"", "   ", "too-short"}) {
            context.withPropertyValues("flighttracker.profile.enabled=true",
                            "flighttracker.rate-limit.ip-hash-pepper=" + pepper)
                    .run(ctx -> assertThat(ctx).getFailure().rootCause()
                            .hasMessageContaining("FLIGHTTRACKER_RATE_LIMIT_PEPPER")
                            .hasMessageContaining("32 bytes"));
        }
    }
}
