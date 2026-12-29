package com.flighttracker.profile;

import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty;
import org.springframework.stereotype.Component;

import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.util.ArrayDeque;
import java.util.Deque;
import java.util.concurrent.ConcurrentHashMap;

/**
 * At most {@link #MAX_PER_MINUTE} requests per rolling minute and profile (social login
 * step 5c-3): reading the profile, the export, the favourite and watched-flight
 * {@code PUT}/{@code DELETE}s and the merge share one allowance. Over that, the
 * controllers answer {@code 429}. The account delete never uses this allowance, so a busy
 * minute cannot stop a user from leaving: it and sign-out have their own, in
 * {@code SignOutRateLimitFilter}, which counts with an instance of this class.
 *
 * <p>Same shape as {@code RestartRateLimiter}: in memory (one app instance; a
 * restart resets it), one deque of recent timestamps per key, every
 * read-modify-write inside {@code compute*()} so it is atomic per key, and
 * {@link #sweep()} forgets keys with no request in the last minute so the map
 * cannot grow without bound. The sweep runs from {@link #tryRequest} at most once
 * a minute rather than on the shared scheduler, so this flag-gated bean adds no
 * {@code @Scheduled} method to the scheduler pool's count. The key lives only in
 * this map and is never logged.
 *
 * <p>Exists only with {@code flighttracker.profile.enabled=true}, like what uses it.
 */
@Component
@ConditionalOnProperty(prefix = "flighttracker.profile", name = "enabled", havingValue = "true")
public class ProfileRateLimiter {

    public static final int MAX_PER_MINUTE = 120;

    private static final Duration WINDOW = Duration.ofMinutes(1);

    private final ConcurrentHashMap<String, Deque<Instant>> requestsByProfile = new ConcurrentHashMap<>();
    private final Clock clock;
    private volatile Instant nextSweep = Instant.MIN;

    public ProfileRateLimiter(Clock clock) {
        this.clock = clock;
    }

    /** Records the request and answers true, or answers false (nothing recorded) if the profile is over the limit. */
    public boolean tryRequest(String profileId) {
        Instant now = clock.instant();
        if (!now.isBefore(nextSweep)) {
            nextSweep = now.plus(WINDOW);
            sweep();
        }
        Instant minuteAgo = now.minus(WINDOW);
        boolean[] allowed = {false};
        requestsByProfile.compute(profileId, (k, existing) -> {
            Deque<Instant> history = existing != null ? existing : new ArrayDeque<>();
            dropBefore(history, minuteAgo);
            if (history.size() < MAX_PER_MINUTE) {
                history.addLast(now);
                allowed[0] = true;
            }
            return history.isEmpty() ? null : history;
        });
        return allowed[0];
    }

    /** Number of profiles currently tracked (for tests). */
    int trackedProfiles() {
        return requestsByProfile.size();
    }

    /** Forgets profiles with no request in the last minute. */
    void sweep() {
        Instant minuteAgo = clock.instant().minus(WINDOW);
        for (String key : requestsByProfile.keySet()) {
            requestsByProfile.computeIfPresent(key, (k, history) -> {
                dropBefore(history, minuteAgo);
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
