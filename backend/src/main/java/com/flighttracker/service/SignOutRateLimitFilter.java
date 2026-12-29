package com.flighttracker.service;

import com.flighttracker.profile.ProfileRateLimiter;
import jakarta.servlet.FilterChain;
import jakarta.servlet.ServletException;
import jakarta.servlet.http.HttpServletRequest;
import jakarta.servlet.http.HttpServletResponse;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty;
import org.springframework.core.Ordered;
import org.springframework.http.HttpMethod;
import org.springframework.security.web.servlet.util.matcher.PathPatternRequestMatcher;
import org.springframework.security.web.util.matcher.OrRequestMatcher;
import org.springframework.security.web.util.matcher.RequestMatcher;
import org.springframework.stereotype.Component;
import org.springframework.web.filter.OncePerRequestFilter;

import java.io.IOException;
import java.time.Clock;

/**
 * Per-client limit on the two ways a sign-in ends: {@code POST /api/auth/logout} and the
 * account delete, {@code DELETE /api/profile}. Together they may be called
 * {@link ProfileRateLimiter#MAX_PER_MINUTE} times a minute per client key; past that the
 * answer is {@code 429}. It runs just after Spring Security's chain, so it counts only
 * the requests that chain lets through.
 *
 * <p>An allowance of its own, shared with no other request: however busy a profile or a
 * browser has been, signing out and leaving still work. The client key is the login
 * filter's ({@link ClientIpResolver#rateLimitKey}); it is held in memory for about a
 * minute and never logged. The trust-local exemption applies the same way.
 *
 * <p>Only exists with {@code flighttracker.profile.enabled=true}, like the two endpoints.
 */
@Component
@ConditionalOnProperty(prefix = "flighttracker.profile", name = "enabled", havingValue = "true")
public class SignOutRateLimitFilter extends OncePerRequestFilter implements Ordered {

    /** Just after Spring Security's chain, which Boot registers at -100. */
    static final int ORDER = -99;

    private static final RequestMatcher SIGN_OUT_PATHS = new OrRequestMatcher(
            PathPatternRequestMatcher.withDefaults().matcher(HttpMethod.POST, "/api/auth/logout"),
            PathPatternRequestMatcher.withDefaults().matcher(HttpMethod.DELETE, "/api/profile"));

    private final ClientIpResolver clientIpResolver;
    private final boolean trustLocal;
    private final ProfileRateLimiter limiter;

    public SignOutRateLimitFilter(ClientIpResolver clientIpResolver,
                                  @Value("${flighttracker.rate-limit.trust-local:false}") boolean trustLocal,
                                  Clock clock) {
        this.clientIpResolver = clientIpResolver;
        this.trustLocal = trustLocal;
        this.limiter = new ProfileRateLimiter(clock);
    }

    @Override
    public int getOrder() {
        return ORDER;
    }

    @Override
    protected boolean shouldNotFilter(HttpServletRequest request) {
        return !SIGN_OUT_PATHS.matches(request);
    }

    @Override
    protected void doFilterInternal(HttpServletRequest request, HttpServletResponse response, FilterChain chain)
            throws ServletException, IOException {
        String ip = clientIpResolver.resolve(request);
        boolean exempt = trustLocal && ClientIpResolver.isLocal(ip);
        if (!exempt && !limiter.tryRequest(ClientIpResolver.rateLimitKey(ip))) {
            LoginRateLimitFilter.reject(response);
            return;
        }
        chain.doFilter(request, response);
    }
}
