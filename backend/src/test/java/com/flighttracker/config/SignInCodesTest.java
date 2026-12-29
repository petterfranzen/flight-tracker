package com.flighttracker.config;

import com.flighttracker.config.SignInCodes.Outcome;
import org.junit.jupiter.api.Test;
import org.springframework.security.authentication.TestingAuthenticationToken;
import org.springframework.security.core.Authentication;

import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.time.ZoneId;
import java.time.ZoneOffset;

import static org.assertj.core.api.Assertions.assertThat;

/** The code that finishes a home-screen sign-in: needs its own starter, works once, and not for long. */
class SignInCodesTest {

    private static final Authentication LOGIN = new TestingAuthenticationToken("someone", null);

    private Instant now = Instant.parse("2026-01-01T00:00:00Z");
    private final SignInCodes codes = new SignInCodes(new Clock() {
        @Override
        public Instant instant() {
            return now;
        }

        @Override
        public ZoneId getZone() {
            return ZoneOffset.UTC;
        }

        @Override
        public Clock withZone(ZoneId zone) {
            return this;
        }
    }, true);

    private static String wrong(String code) {
        return code.startsWith("0") ? "1" + code.substring(1) : "0" + code.substring(1);
    }

    @Test
    void theRightCodeReleasesTheSignInOnce() {
        String code = codes.issue("app", LOGIN);
        assertThat(code).matches("\\d{8}");

        assertThat(codes.claim("app", code)).isEqualTo(new SignInCodes.Claim(Outcome.SIGNED_IN, LOGIN));
        assertThat(codes.claim("app", code).outcome()).isEqualTo(Outcome.NOTHING_WAITING);
    }

    @Test
    void neitherTheCodeNorTheStarterIsEnoughAlone() {
        String code = codes.issue("app", LOGIN);

        assertThat(codes.claim("another", code).outcome()).isEqualTo(Outcome.NOTHING_WAITING);
        assertThat(codes.claim((String) null, code).outcome()).isEqualTo(Outcome.NOTHING_WAITING);
        assertThat(codes.claim("app", "").outcome()).isEqualTo(Outcome.WRONG_CODE);
        assertThat(codes.claim("app", code).outcome()).as("still there for its owner").isEqualTo(Outcome.SIGNED_IN);
    }

    @Test
    void theFifthWrongCodeEndsIt() {
        String code = codes.issue("app", LOGIN);
        for (int i = 1; i < SignInCodes.MAX_TRIES; i++) {
            assertThat(codes.claim("app", wrong(code)).outcome()).isEqualTo(Outcome.WRONG_CODE);
        }
        assertThat(codes.claim("app", wrong(code)).outcome()).isEqualTo(Outcome.NOTHING_WAITING);
        assertThat(codes.claim("app", code).outcome()).isEqualTo(Outcome.NOTHING_WAITING);
    }

    @Test
    void aCodeExpires() {
        String code = codes.issue("app", LOGIN);
        now = now.plus(SignInCodes.TTL).plus(Duration.ofMillis(1));
        assertThat(codes.claim("app", code).outcome()).isEqualTo(Outcome.NOTHING_WAITING);
        assertThat(codes.size()).isZero();
    }

    @Test
    void onlySoManyAreKept() {
        for (int i = 0; i <= SignInCodes.MAX_WAITING; i++) {
            codes.issue("app-" + i, LOGIN);
        }
        assertThat(codes.size()).isEqualTo(SignInCodes.MAX_WAITING);
        assertThat(codes.claim("app-0", "").outcome()).as("the oldest went").isEqualTo(Outcome.NOTHING_WAITING);
    }
}
