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
 * At most {@link #MAX_WRITES_PER_MINUTE} profile writes per rolling minute per
 * profile (social login step 5c-3): the favourite and watched-flight
 * {@code PUT}/{@code DELETE}s and the merge. Over that, the controller answers
 * {@code 429}. The account delete is exempt: a user must always be able to leave.
 *
 * <p>Same shape as {@code RestartRateLimiter}: in memory (one app instance; a
 * restart resets it), one deque of recent timestamps per key, every
 * read-modify-write inside {@code compute*()} so it is atomic per key, and
 * {@link #sweep()} forgets keys with no write in the last minute so the map
 * cannot grow without bound. The sweep runs from {@link #tryWrite} at most once
 * a minute rather than on the shared scheduler, so this flag-gated bean adds no
 * {@code @Scheduled} method to the scheduler pool's count. The key is the resolved profile id; it lives only
 * in this map and is never logged.
 *
 * <p>Exists only with {@code flighttracker.profile.enabled=true}, like the
 * controller that uses it.
 */
@Component
@ConditionalOnProperty(prefix = "flighttracker.profile", name = "enabled", havingValue = "true")
public class ProfileWriteRateLimiter {

    public static final int MAX_WRITES_PER_MINUTE = 120;

    private static final Duration WINDOW = Duration.ofMinutes(1);

    private final ConcurrentHashMap<String, Deque<Instant>> writesByProfile = new ConcurrentHashMap<>();
    private final Clock clock;
    private volatile Instant nextSweep = Instant.MIN;

    public ProfileWriteRateLimiter(Clock clock) {
        this.clock = clock;
    }

    /** Records the write and answers true, or answers false (nothing recorded) if the profile is over the limit. */
    public boolean tryWrite(String profileId) {
        Instant now = clock.instant();
        if (!now.isBefore(nextSweep)) {
            nextSweep = now.plus(WINDOW);
            sweep();
        }
        Instant minuteAgo = now.minus(WINDOW);
        boolean[] allowed = {false};
        writesByProfile.compute(profileId, (k, existing) -> {
            Deque<Instant> history = existing != null ? existing : new ArrayDeque<>();
            dropBefore(history, minuteAgo);
            if (history.size() < MAX_WRITES_PER_MINUTE) {
                history.addLast(now);
                allowed[0] = true;
            }
            return history.isEmpty() ? null : history;
        });
        return allowed[0];
    }

    /** Number of profiles currently tracked (for tests). */
    int trackedProfiles() {
        return writesByProfile.size();
    }

    /** Forgets profiles with no write in the last minute. */
    void sweep() {
        Instant minuteAgo = clock.instant().minus(WINDOW);
        for (String key : writesByProfile.keySet()) {
            writesByProfile.computeIfPresent(key, (k, history) -> {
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
