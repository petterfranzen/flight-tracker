package com.flighttracker.service.schedule;

import com.flighttracker.config.AgentRequestGuard;
import com.flighttracker.service.ClientIpResolver;
import jakarta.servlet.http.HttpServletRequest;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.stereotype.Component;

import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.util.ArrayDeque;
import java.util.Deque;
import java.util.Optional;
import java.util.concurrent.ConcurrentHashMap;

/**
 * At most {@link #MAX_PER_HOUR} {@code GET /api/schedule/details} requests per client per rolling
 * hour (#547). Every cache miss behind that endpoint spends paid AeroDataBox units from a small
 * daily budget, so one anonymous caller cycling flight numbers could otherwise starve real
 * watched-flight lookups for the rest of the day.
 *
 * <p>Same shape as {@code ProfileWriteRateLimiter} and {@code RestartRateLimiter}: in memory (one
 * app instance; a restart resets it), one deque of recent timestamps per key, every
 * read-modify-write inside {@code compute*()} so it is atomic per key, and a sweep at most once an
 * hour from {@link #tryAcquire} so the map cannot grow without bound. The key is
 * {@code ClientIpResolver.rateLimitKey}; it lives only in this map and is never logged.
 */
@Component
public class DetailsRateLimiter {

    public static final int MAX_PER_HOUR = 10;

    static final Duration WINDOW = Duration.ofHours(1);

    private final ConcurrentHashMap<String, Deque<Instant>> requestsByClient = new ConcurrentHashMap<>();
    private final Clock clock;
    private final ClientIpResolver clientIpResolver;
    private final AgentRequestGuard requestGuard;
    private volatile Instant nextSweep = Instant.MIN;

    @Autowired
    public DetailsRateLimiter(Clock clock, ClientIpResolver clientIpResolver, AgentRequestGuard requestGuard) {
        this.clock = clock;
        this.clientIpResolver = clientIpResolver;
        this.requestGuard = requestGuard;
    }

    /**
     * As {@link #tryAcquire(String)} for the request's client, keyed like the restart limiter
     * ({@code ClientIpResolver.rateLimitKey}, the /64 for IPv6). A local caller is exempt only when
     * the trust-local gate is on: in production every request arrives from cloudflared on
     * 127.0.0.1, so nothing is exempt there.
     */
    public Optional<Duration> tryAcquire(HttpServletRequest request) {
        String ip = clientIpResolver.resolve(request);
        if (requestGuard.isLocalExempt(ip)) return Optional.empty();
        return tryAcquire(ClientIpResolver.rateLimitKey(ip));
    }

    /**
     * Records the request and answers empty, or, when the client is over the limit, answers how
     * long until its oldest request in the window expires (nothing is recorded).
     */
    Optional<Duration> tryAcquire(String clientKey) {
        Instant now = clock.instant();
        if (!now.isBefore(nextSweep)) {
            nextSweep = now.plus(WINDOW);
            sweep();
        }
        Instant hourAgo = now.minus(WINDOW);
        Duration[] retryAfter = {null};
        requestsByClient.compute(clientKey, (k, existing) -> {
            Deque<Instant> history = existing != null ? existing : new ArrayDeque<>();
            dropBefore(history, hourAgo);
            if (history.size() < MAX_PER_HOUR) {
                history.addLast(now);
            } else {
                Duration wait = Duration.between(now, history.peekFirst().plus(WINDOW));
                retryAfter[0] = wait.isNegative() ? Duration.ZERO : wait;
            }
            return history.isEmpty() ? null : history;
        });
        return Optional.ofNullable(retryAfter[0]);
    }

    /** Number of clients currently tracked (for tests). */
    int trackedClients() {
        return requestsByClient.size();
    }

    /** Forgets clients with no request in the last hour. */
    void sweep() {
        Instant hourAgo = clock.instant().minus(WINDOW);
        for (String key : requestsByClient.keySet()) {
            requestsByClient.computeIfPresent(key, (k, history) -> {
                dropBefore(history, hourAgo);
                return history.isEmpty() ? null : history;
            });
        }
    }

    private static void dropBefore(Deque<Instant> history, Instant cutoff) {
        while (!history.isEmpty() && history.peekFirst().isBefore(cutoff)) {
            history.pollFirst();
        }
    }
}
