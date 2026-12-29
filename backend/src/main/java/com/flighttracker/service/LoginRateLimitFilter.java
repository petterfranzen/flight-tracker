package com.flighttracker.service;

import jakarta.servlet.FilterChain;
import jakarta.servlet.ServletException;
import jakarta.servlet.http.HttpServletRequest;
import jakarta.servlet.http.HttpServletResponse;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty;
import org.springframework.core.Ordered;
import org.springframework.http.HttpStatus;
import org.springframework.http.MediaType;
import org.springframework.security.web.servlet.util.matcher.PathPatternRequestMatcher;
import org.springframework.security.web.util.matcher.OrRequestMatcher;
import org.springframework.security.web.util.matcher.RequestMatcher;
import org.springframework.stereotype.Component;
import org.springframework.web.filter.OncePerRequestFilter;

import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.util.ArrayDeque;
import java.util.Deque;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.atomic.AtomicReference;

/**
 * Per-client limit on the sign-in paths (social login step 5c-4): the OAuth
 * authorization start ({@code /oauth2/authorization/*}) and the provider's
 * callback ({@code /login/oauth2/code/*}), and the code that finishes a home-screen
 * sign-in ({@code /api/auth/claim}), together may be hit at most
 * {@code login-per-ip-per-minute} times a minute and {@code login-per-ip-per-day}
 * times in a rolling 24h per client key; past that the request is answered
 * {@code 429} with the app's generic error body, before Spring Security's chain
 * (registered at {@code -100}) starts a login or redeems a code.
 *
 * <p>The client key is {@link ClientIpResolver#rateLimitKey} of the resolved
 * client IP (the /64 for IPv6), and the map holds only its
 * {@link ClientKeyToken} (an HMAC under the rate-limit pepper), never the raw
 * address. The counting follows {@link RestartRateLimiter}: one deque of recent
 * attempts per key, refused attempts are not recorded, and the trust-local
 * exemption applies the same way. Keys idle for a day are pruned, at most once
 * per {@link #SWEEP_INTERVAL}, on the request path rather than with a
 * {@code @Scheduled} task, so the scheduler pool is unchanged.
 *
 * <p>Only exists with {@code flighttracker.profile.enabled=true}: with the flag
 * off these paths do not exist and nothing about any request changes.
 */
@Component
@ConditionalOnProperty(prefix = "flighttracker.profile", name = "enabled", havingValue = "true")
public class LoginRateLimitFilter extends OncePerRequestFilter implements Ordered {

    /** After SecurityHeadersFilter (-110), ahead of Spring Security's chain (-100). */
    static final int ORDER = -106;

    static final Duration SWEEP_INTERVAL = Duration.ofMinutes(10);

    /** The patterns Spring Security's oauth2Login uses by default, with the same matcher, and the claim. */
    private static final RequestMatcher LOGIN_PATHS = new OrRequestMatcher(
            PathPatternRequestMatcher.withDefaults().matcher("/oauth2/authorization/*"),
            PathPatternRequestMatcher.withDefaults().matcher("/login/oauth2/code/*"),
            PathPatternRequestMatcher.withDefaults().matcher("/api/auth/claim"));

    private final ClientIpResolver clientIpResolver;
    private final int perMinuteMax;
    private final int perDayMax;
    private final boolean trustLocal;
    private final String pepper;
    private final Clock clock;

    private final ConcurrentHashMap<ClientKeyToken, Deque<Instant>> attemptsByKey = new ConcurrentHashMap<>();
    private final AtomicReference<Instant> lastSweep;

    @Autowired
    public LoginRateLimitFilter(ClientIpResolver clientIpResolver,
                                @Value("${flighttracker.rate-limit.login-per-ip-per-minute:20}") int perMinuteMax,
                                @Value("${flighttracker.rate-limit.login-per-ip-per-day:300}") int perDayMax,
                                @Value("${flighttracker.rate-limit.trust-local:false}") boolean trustLocal,
                                @Value("${flighttracker.rate-limit.ip-hash-pepper:}") String pepper,
                                Clock clock) {
        this.clientIpResolver = clientIpResolver;
        this.perMinuteMax = perMinuteMax;
        this.perDayMax = perDayMax;
        this.trustLocal = trustLocal;
        this.pepper = requirePepper(pepper);
        this.clock = clock;
        this.lastSweep = new AtomicReference<>(clock.instant());
    }

    /**
     * Every sign-in start needs the pepper, so with sign-in on a missing or short one stops
     * the app from starting, as {@code SubjectHash} does for its own: the mistake shows at
     * deploy time instead of at the first sign-in. Not {@link IpHashPepper}'s random
     * stand-in, which is for runs without sign-in.
     */
    private static String requirePepper(String configured) {
        String pepper = configured == null ? "" : configured.trim();
        if (pepper.getBytes(StandardCharsets.UTF_8).length < ClientKeyToken.MIN_PEPPER_BYTES) {
            throw new IllegalStateException("Sign-in is on, so flighttracker.rate-limit.ip-hash-pepper "
                    + "(FLIGHTTRACKER_RATE_LIMIT_PEPPER) must be set, to at least "
                    + ClientKeyToken.MIN_PEPPER_BYTES + " bytes");
        }
        return pepper;
    }

    @Override
    public int getOrder() {
        return ORDER;
    }

    @Override
    protected boolean shouldNotFilter(HttpServletRequest request) {
        return !LOGIN_PATHS.matches(request);
    }

    @Override
    protected void doFilterInternal(HttpServletRequest request, HttpServletResponse response, FilterChain chain)
            throws ServletException, IOException {
        String ip = clientIpResolver.resolve(request);
        boolean exempt = trustLocal && ClientIpResolver.isLocal(ip);
        if (!exempt && !tryRecord(ClientIpResolver.rateLimitKey(ip))) {
            reject(response);
            return;
        }
        chain.doFilter(request, response);
    }

    /** Records an attempt for this key and returns true, or returns false (recording nothing) over a limit. */
    boolean tryRecord(String key) {
        Instant now = clock.instant();
        sweepIfDue(now);
        Instant dayAgo = now.minus(Duration.ofDays(1));
        Instant minuteAgo = now.minus(Duration.ofMinutes(1));
        boolean[] allowed = {false};
        attemptsByKey.compute(ClientKeyToken.of(pepper, key), (k, existing) -> {
            Deque<Instant> history = existing != null ? existing : new ArrayDeque<>();
            while (!history.isEmpty() && history.peekFirst().isBefore(dayAgo)) {
                history.pollFirst();
            }
            long lastMinute = history.stream().filter(t -> !t.isBefore(minuteAgo)).count();
            if (history.size() < perDayMax && lastMinute < perMinuteMax) {
                history.addLast(now);
                allowed[0] = true;
            }
            return history.isEmpty() ? null : history;
        });
        return allowed[0];
    }

    private void sweepIfDue(Instant now) {
        Instant last = lastSweep.get();
        if (!now.isBefore(last.plus(SWEEP_INTERVAL)) && lastSweep.compareAndSet(last, now)) {
            sweep();
        }
    }

    /** Drops attempts older than 24h and forgets keys with none left. */
    void sweep() {
        Instant dayAgo = clock.instant().minus(Duration.ofDays(1));
        for (ClientKeyToken token : attemptsByKey.keySet()) {
            attemptsByKey.computeIfPresent(token, (k, history) -> {
                while (!history.isEmpty() && history.peekFirst().isBefore(dayAgo)) {
                    history.pollFirst();
                }
                return history.isEmpty() ? null : history;
            });
        }
    }

    /** Number of keys currently tracked (for tests). */
    int trackedKeys() {
        return attemptsByKey.size();
    }

    /** The 429 in the same one-field shape as GenericErrorController. */
    static void reject(HttpServletResponse response) throws IOException {
        response.setStatus(HttpStatus.TOO_MANY_REQUESTS.value());
        response.setContentType(MediaType.APPLICATION_JSON_VALUE);
        response.setCharacterEncoding(StandardCharsets.UTF_8.name());
        response.setHeader("Cache-Control", "no-store");
        response.getWriter().write("{\"error\":\"" + HttpStatus.TOO_MANY_REQUESTS.getReasonPhrase() + "\"}");
    }
}
