package com.flighttracker.profile;

import org.junit.jupiter.api.Test;
import org.springframework.boot.test.context.runner.ApplicationContextRunner;

import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.time.ZoneId;
import java.time.ZoneOffset;

import static org.assertj.core.api.Assertions.assertThat;

/** Social login 5c-3: at most 120 profile writes per minute per profile. */
class ProfileWriteRateLimiterTest {

    /** A clock the test moves by hand. */
    static final class MutableClock extends Clock {
        private Instant now = Instant.parse("2026-12-01T12:00:00Z");

        void advance(Duration d) {
            now = now.plus(d);
        }

        @Override public ZoneId getZone() { return ZoneOffset.UTC; }
        @Override public Clock withZone(ZoneId zone) { return this; }
        @Override public Instant instant() { return now; }
    }

    private final MutableClock clock = new MutableClock();
    private final ProfileWriteRateLimiter limiter = new ProfileWriteRateLimiter(clock);

    private void writeTheLimit(String profileId) {
        for (int i = 0; i < ProfileWriteRateLimiter.MAX_WRITES_PER_MINUTE; i++) {
            assertThat(limiter.tryWrite(profileId)).as("write %d", i + 1).isTrue();
        }
    }

    @Test
    void the121stWriteInAMinuteIsRefused() {
        assertThat(ProfileWriteRateLimiter.MAX_WRITES_PER_MINUTE).isEqualTo(120);
        writeTheLimit("profile-a");
        clock.advance(Duration.ofSeconds(59));
        assertThat(limiter.tryWrite("profile-a")).isFalse();
    }

    @Test
    void theNextMinuteIsAllowedAgain() {
        writeTheLimit("profile-a");
        assertThat(limiter.tryWrite("profile-a")).isFalse();
        clock.advance(Duration.ofSeconds(61));
        writeTheLimit("profile-a");
        assertThat(limiter.tryWrite("profile-a")).isFalse();
    }

    @Test
    void separateProfilesAreIndependent() {
        writeTheLimit("profile-a");
        assertThat(limiter.tryWrite("profile-a")).isFalse();
        writeTheLimit("profile-b");
    }

    @Test
    void sweepForgetsIdleProfilesAndKeepsRecentOnes() {
        for (int i = 0; i < 500; i++) limiter.tryWrite("idle-" + i);
        clock.advance(Duration.ofSeconds(61));
        limiter.tryWrite("recent"); // over a minute since the last sweep, so this one sweeps
        assertThat(limiter.trackedProfiles()).isEqualTo(1);
    }

    @Test
    void flagOffHasNoLimiter_flagOnHasOne() {
        ApplicationContextRunner runner = new ApplicationContextRunner()
                .withBean(Clock.class, () -> clock)
                .withUserConfiguration(ProfileWriteRateLimiter.class);
        runner.withPropertyValues("flighttracker.profile.enabled=false")
                .run(context -> assertThat(context).doesNotHaveBean(ProfileWriteRateLimiter.class));
        runner.run(context -> assertThat(context).doesNotHaveBean(ProfileWriteRateLimiter.class));
        runner.withPropertyValues("flighttracker.profile.enabled=true")
                .run(context -> assertThat(context).hasSingleBean(ProfileWriteRateLimiter.class));
    }
}
