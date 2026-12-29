package com.flighttracker.service;

import com.flighttracker.profile.ProfileRateLimiter;
import com.flighttracker.service.RateLimitPruningTest.MutableClock;
import org.junit.jupiter.api.Test;
import org.springframework.boot.test.context.runner.ApplicationContextRunner;
import org.springframework.mock.web.MockHttpServletRequest;
import org.springframework.mock.web.MockHttpServletResponse;

import java.time.Clock;
import java.time.Duration;

import static org.assertj.core.api.Assertions.assertThat;

/** {@link SignOutRateLimitFilter}: sign-out and account delete share 120 a minute per client, and nothing else counts. */
class SignOutRateLimitFilterTest {

    private static final String CLIENT = "203.0.113.9";

    private final MutableClock clock = new MutableClock();

    private SignOutRateLimitFilter filter(boolean trustLocal) {
        return new SignOutRateLimitFilter(new ClientIpResolver("127.0.0.1,::1"), trustLocal, clock);
    }

    private static MockHttpServletResponse hit(SignOutRateLimitFilter filter, String method, String path, String ip)
            throws Exception {
        MockHttpServletRequest request = new MockHttpServletRequest(method, path);
        request.setRemoteAddr(ip);
        MockHttpServletResponse response = new MockHttpServletResponse();
        filter.doFilter(request, response, (req, res) -> { });
        return response;
    }

    @Test
    void the121stInAMinuteIsRefusedForThatClientOnly() throws Exception {
        SignOutRateLimitFilter filter = filter(false);
        for (int i = 0; i < ProfileRateLimiter.MAX_PER_MINUTE; i++) {
            MockHttpServletResponse allowed = i % 2 == 0
                    ? hit(filter, "POST", "/api/auth/logout", CLIENT)
                    : hit(filter, "DELETE", "/api/profile", CLIENT);
            assertThat(allowed.getStatus()).isEqualTo(200);
        }

        MockHttpServletResponse refused = hit(filter, "POST", "/api/auth/logout", CLIENT);
        assertThat(refused.getStatus()).isEqualTo(429);
        assertThat(refused.getContentAsString()).isEqualTo("{\"error\":\"Too Many Requests\"}");
        assertThat(hit(filter, "DELETE", "/api/profile", CLIENT).getStatus()).isEqualTo(429);
        assertThat(hit(filter, "DELETE", "/api/profile", "198.51.100.7").getStatus()).isEqualTo(200);

        clock.advance(Duration.ofSeconds(61));
        assertThat(hit(filter, "DELETE", "/api/profile", CLIENT).getStatus()).isEqualTo(200);
    }

    @Test
    void nothingElseUsesTheAllowance() throws Exception {
        SignOutRateLimitFilter filter = filter(false);
        for (int i = 0; i < 200; i++) {
            assertThat(hit(filter, "GET", "/api/profile", CLIENT).getStatus()).isEqualTo(200);
            assertThat(hit(filter, "DELETE", "/api/profile/favorite", CLIENT).getStatus()).isEqualTo(200);
            assertThat(hit(filter, "PUT", "/api/profile/watched", CLIENT).getStatus()).isEqualTo(200);
        }
        assertThat(hit(filter, "DELETE", "/api/profile", CLIENT).getStatus()).isEqualTo(200);
        assertThat(hit(filter, "POST", "/api/auth/logout", CLIENT).getStatus()).isEqualTo(200);
    }

    @Test
    void localCallersAreExemptOnlyWithTrustLocal() throws Exception {
        SignOutRateLimitFilter trusting = filter(true);
        SignOutRateLimitFilter strict = filter(false);
        for (int i = 0; i < ProfileRateLimiter.MAX_PER_MINUTE; i++) {
            hit(trusting, "POST", "/api/auth/logout", "127.0.0.1");
            hit(strict, "POST", "/api/auth/logout", "127.0.0.1");
        }
        assertThat(hit(trusting, "POST", "/api/auth/logout", "127.0.0.1").getStatus()).isEqualTo(200);
        assertThat(hit(strict, "POST", "/api/auth/logout", "127.0.0.1").getStatus()).isEqualTo(429);
    }

    @Test
    void existsOnlyWithTheFlagOnAndRunsJustAfterTheSecurityChain() {
        ApplicationContextRunner context = new ApplicationContextRunner()
                .withBean(Clock.class, () -> clock)
                .withBean(ClientIpResolver.class, () -> new ClientIpResolver("127.0.0.1,::1"))
                .withUserConfiguration(SignOutRateLimitFilter.class);
        context.run(ctx -> assertThat(ctx).doesNotHaveBean(SignOutRateLimitFilter.class));
        context.withPropertyValues("flighttracker.profile.enabled=true")
                .run(ctx -> assertThat(ctx.getBean(SignOutRateLimitFilter.class).getOrder())
                        .as("Spring Security's chain is registered at -100").isEqualTo(-99));
    }
}
