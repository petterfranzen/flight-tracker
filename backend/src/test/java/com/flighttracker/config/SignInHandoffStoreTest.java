package com.flighttracker.config;

import jakarta.servlet.http.Cookie;
import org.junit.jupiter.api.Test;
import org.springframework.http.ResponseCookie;
import org.springframework.mock.web.MockHttpServletRequest;
import org.springframework.security.authentication.TestingAuthenticationToken;
import org.springframework.security.core.Authentication;

import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.time.ZoneId;
import java.time.ZoneOffset;

import static org.assertj.core.api.Assertions.assertThat;

/**
 * The one-time sign-in handoff store (section9-hq #485): a completed login is claimed
 * once, only with the secret cookie of the jar that started it, and only within
 * {@link SignInHandoffStore#TTL}; the public id alone attaches and claims nothing.
 */
class SignInHandoffStoreTest {

    private final MutableClock clock = new MutableClock();
    private final SignInHandoffStore store = new SignInHandoffStore(clock, true);
    private final Authentication login = new TestingAuthenticationToken("user", null, "ROLE_USER");

    private static MockHttpServletRequest withCookie(String value) {
        MockHttpServletRequest request = new MockHttpServletRequest();
        if (value != null) {
            request.setCookies(new Cookie(SignInHandoffStore.COOKIE_NAME, value));
        }
        return request;
    }

    /** The authorization start {@code /oauth2/authorization/x?handoff=id}, with the given cookie. */
    private static MockHttpServletRequest authorizationStart(String id, String cookie) {
        MockHttpServletRequest request = withCookie(cookie);
        request.setParameter(SignInHandoffStore.PARAMETER, id);
        return request;
    }

    @Test
    void aCompletedHandoffIsClaimedOnceWithItsCookie() {
        SignInHandoffStore.Started started = store.start();
        assertThat(store.attach(authorizationStart(started.id(), started.cookieValue()))).isEqualTo(started.id());
        assertThat(store.claim(withCookie(started.cookieValue())))
                .as("not completed yet: nothing, and it stays claimable").isNull();

        assertThat(store.complete(started.id(), login)).isTrue();
        assertThat(store.complete(started.id(), new TestingAuthenticationToken("other", null)))
                .as("a handoff completes once").isFalse();
        assertThat(store.claim(withCookie(started.cookieValue()))).isSameAs(login);
        assertThat(store.claim(withCookie(started.cookieValue()))).as("burned after one claim").isNull();
    }

    @Test
    void aClaimWithoutOrWithAWrongCookieGetsNothingAndLeavesTheHandoffAlone() {
        SignInHandoffStore.Started started = store.start();
        store.complete(started.id(), login);

        assertThat(store.claim(withCookie(null))).isNull();
        assertThat(store.claim(withCookie(started.id()))).as("the id alone").isNull();
        assertThat(store.claim(withCookie(started.id() + ".wrong-secret"))).isNull();
        assertThat(store.claim(withCookie(started.id() + "." + started.id()))).isNull();
        assertThat(store.claim(withCookie(started.cookieValue())))
                .as("wrong guesses did not burn the owner's handoff").isSameAs(login);
    }

    @Test
    void anUnknownHandoffIsNothing() {
        assertThat(store.complete("no-such-id", login)).isFalse();
        assertThat(store.claim(withCookie("no-such-id.secret"))).isNull();
        assertThat(store.attach(authorizationStart("no-such-id", "no-such-id.secret"))).isNull();
    }

    @Test
    void aHandoffExpiresFiveMinutesAfterItsStart() {
        SignInHandoffStore.Started started = store.start();
        store.complete(started.id(), login);
        clock.advance(SignInHandoffStore.TTL.plusSeconds(1));
        assertThat(store.claim(withCookie(started.cookieValue()))).isNull();

        SignInHandoffStore.Started late = store.start();
        clock.advance(SignInHandoffStore.TTL.plusSeconds(1));
        assertThat(store.complete(late.id(), login)).as("too late to complete").isFalse();
    }

    @Test
    void attachingNeedsTheIdAndItsSecretTogether() {
        SignInHandoffStore.Started victim = store.start();
        SignInHandoffStore.Started attacker = store.start();

        assertThat(store.attach(authorizationStart(victim.id(), null)))
                .as("the victim's id without its secret attaches nothing").isNull();
        assertThat(store.attach(authorizationStart(victim.id(), attacker.cookieValue())))
                .as("the victim's id with someone else's secret attaches nothing").isNull();
        assertThat(store.attach(authorizationStart(null, victim.cookieValue())))
                .as("a plain sign-in carries no handoff even with a cookie").isNull();

        store.complete(victim.id(), login);
        assertThat(store.attach(authorizationStart(victim.id(), victim.cookieValue())))
                .as("a completed handoff takes no further logins").isNull();
    }

    @Test
    void theCookieIsHttpOnlyStrictAndShortLived() {
        ResponseCookie cookie = store.cookie("id.secret");
        assertThat(cookie.isHttpOnly()).isTrue();
        assertThat(cookie.isSecure()).isTrue();
        assertThat(cookie.getSameSite()).isEqualTo("Strict");
        assertThat(cookie.getMaxAge()).isEqualTo(Duration.ofMinutes(5));
        assertThat(store.cookie("").getMaxAge()).isEqualTo(Duration.ZERO);
    }

    @Test
    void theCookieIsHostPrefixedWhenSecureAndPlainOnlyForInsecureRuns() {
        ResponseCookie secure = store.cookie("id.secret");
        assertThat(secure.getName()).isEqualTo("__Host-FT_HANDOFF");
        assertThat(secure.getPath()).isEqualTo("/");
        assertThat(secure.getDomain()).isNull();
        assertThat(secure.isSecure()).isTrue();

        SignInHandoffStore insecure = new SignInHandoffStore(clock, false);
        assertThat(insecure.cookie("id.secret").getName())
                .as("a browser rejects __Host- without Secure, so local http drops the prefix")
                .isEqualTo("FT_HANDOFF");
        SignInHandoffStore.Started started = insecure.start();
        insecure.complete(started.id(), login);
        MockHttpServletRequest prefixed = new MockHttpServletRequest();
        prefixed.setCookies(new Cookie("__Host-FT_HANDOFF", started.cookieValue()));
        assertThat(insecure.claim(prefixed)).as("each store reads only its own name").isNull();
    }

    @Test
    void theStoreIsBounded() {
        SignInHandoffStore.Started first = store.start();
        for (int i = 0; i < SignInHandoffStore.MAX_PENDING; i++) {
            store.start();
        }
        assertThat(store.complete(first.id(), login)).as("the oldest was evicted").isFalse();
    }

    private static final class MutableClock extends Clock {
        private Instant now = Instant.parse("2026-12-02T12:00:00Z");

        void advance(Duration d) {
            now = now.plus(d);
        }

        @Override public ZoneId getZone() { return ZoneOffset.UTC; }
        @Override public Clock withZone(ZoneId zone) { return this; }
        @Override public Instant instant() { return now; }
    }
}
