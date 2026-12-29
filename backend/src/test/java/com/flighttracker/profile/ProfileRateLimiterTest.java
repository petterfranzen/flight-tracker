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
class ProfileRateLimiterTest {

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
    private final ProfileRateLimiter limiter = new ProfileRateLimiter(clock);

    private void writeTheLimit(String profileId) {
        for (int i = 0; i < ProfileRateLimiter.MAX_PER_MINUTE; i++) {
            assertThat(limiter.tryRequest(profileId)).as("write %d", i + 1).isTrue();
        }
    }

    @Test
    void the121stWriteInAMinuteIsRefused() {
        assertThat(ProfileRateLimiter.MAX_PER_MINUTE).isEqualTo(120);
        writeTheLimit("profile-a");
        clock.advance(Duration.ofSeconds(59));
        assertThat(limiter.tryRequest("profile-a")).isFalse();
    }

    @Test
    void theNextMinuteIsAllowedAgain() {
        writeTheLimit("profile-a");
        assertThat(limiter.tryRequest("profile-a")).isFalse();
        clock.advance(Duration.ofSeconds(61));
        writeTheLimit("profile-a");
        assertThat(limiter.tryRequest("profile-a")).isFalse();
    }

    @Test
    void separateProfilesAreIndependent() {
        writeTheLimit("profile-a");
        assertThat(limiter.tryRequest("profile-a")).isFalse();
        writeTheLimit("profile-b");
    }

    @Test
    void sweepForgetsIdleProfilesAndKeepsRecentOnes() {
        for (int i = 0; i < 500; i++) limiter.tryRequest("idle-" + i);
        clock.advance(Duration.ofSeconds(61));
        limiter.tryRequest("recent"); // over a minute since the last sweep, so this one sweeps
        assertThat(limiter.trackedProfiles()).isEqualTo(1);
    }

    @Test
    void flagOffHasNoLimiter_flagOnHasOne() {
        ApplicationContextRunner runner = new ApplicationContextRunner()
                .withBean(Clock.class, () -> clock)
                .withUserConfiguration(ProfileRateLimiter.class);
        runner.withPropertyValues("flighttracker.profile.enabled=false")
                .run(context -> assertThat(context).doesNotHaveBean(ProfileRateLimiter.class));
        runner.run(context -> assertThat(context).doesNotHaveBean(ProfileRateLimiter.class));
        runner.withPropertyValues("flighttracker.profile.enabled=true")
                .run(context -> assertThat(context).hasSingleBean(ProfileRateLimiter.class));
    }
}
