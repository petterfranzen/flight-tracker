package com.flighttracker.config;

import java.util.List;
import java.util.ArrayList;
import jakarta.servlet.http.HttpServletRequest;
import org.junit.jupiter.api.Test;
import jakarta.servlet.http.Cookie;
import org.springframework.mock.web.MockHttpServletRequest;
import org.springframework.mock.web.MockHttpServletResponse;
import org.springframework.security.oauth2.core.endpoint.OAuth2AuthorizationRequest;

import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.time.ZoneId;
import java.time.ZoneOffset;

import static org.assertj.core.api.Assertions.assertThat;

/**
 * The pending-authorization-request store (security: section9-hq #404, H3).
 *
 * <p>Its whole job is to keep an anonymous {@code /oauth2/authorization/*} start
 * from touching the session, so the tests below pin the two properties that make
 * that safe to leave running unattended: a request round-trips by {@code state},
 * and the store stays bounded in both count and age. A pending request is also bound
 * to the browser that started it by a nonce cookie, so a callback carrying someone
 * else's {@code state} (login CSRF) resolves to nothing.
 */
class BoundedAuthorizationRequestRepositoryTest {

    private static OAuth2AuthorizationRequest request(String state) {
        return OAuth2AuthorizationRequest.authorizationCode()
                .authorizationUri("https://accounts.example.com/o/oauth2/v2/auth")
                .clientId("test-client-id")
                .redirectUri("https://flight.example.com/login/oauth2/code/test")
                .state(state)
                .build();
    }

    /** A request carrying a {@code state} query parameter, as the provider's callback has. */
    private static MockHttpServletRequest callback(String state) {
        MockHttpServletRequest request = new MockHttpServletRequest();
        request.setParameter("state", state);
        return request;
    }

    private static MockHttpServletResponse response() {
        return new MockHttpServletResponse();
    }

    /** Starts a login for {@code state} and returns its callback, carrying the cookie the start set. */
    private static MockHttpServletRequest start(BoundedAuthorizationRequestRepository repository, String state) {
        return start(repository, state, "203.0.113.1");
    }

    private static MockHttpServletRequest start(BoundedAuthorizationRequestRepository repository, String state,
            String client) {
        MockHttpServletRequest start = new MockHttpServletRequest();
        start.setRemoteAddr(client);
        MockHttpServletResponse started = response();
        repository.saveAuthorizationRequest(request(state), start, started);
        MockHttpServletRequest callback = callback(state);
        callback.setCookies(started.getCookie(BoundedAuthorizationRequestRepository.SECURE_COOKIE_NAME));
        return callback;
    }

    @Test
    void aSavedRequestRoundTripsAndIsConsumedOnce() {
        BoundedAuthorizationRequestRepository repository = new BoundedAuthorizationRequestRepository();
        MockHttpServletRequest callback = start(repository, "state-1");

        assertThat(repository.loadAuthorizationRequest(callback))
                .as("the request is readable before the callback consumes it").isNotNull();
        MockHttpServletResponse consumed = response();
        assertThat(repository.removeAuthorizationRequest(callback, consumed))
                .as("the callback consumes it").isNotNull();
        assertThat(consumed.getCookie(BoundedAuthorizationRequestRepository.SECURE_COOKIE_NAME).getMaxAge())
                .as("and clears the binding cookie").isZero();
        assertThat(repository.removeAuthorizationRequest(callback, response()))
                .as("and only once — a replayed state resolves to nothing").isNull();
    }

    @Test
    void startingALoginSetsAShortLivedHardenedBindingCookie() {
        MockHttpServletResponse started = response();
        new BoundedAuthorizationRequestRepository()
                .saveAuthorizationRequest(request("state-1"), new MockHttpServletRequest(), started);

        String header = started.getHeader("Set-Cookie");
        assertThat(header).startsWith(BoundedAuthorizationRequestRepository.SECURE_COOKIE_NAME + "=")
                .contains("Path=/;", "Max-Age=600", "HttpOnly", "Secure", "SameSite=Lax");
    }

    @Test
    void aCallbackFromAnotherBrowserResolvesToNothing() {
        // Login CSRF: an attacker starts a login, then has a victim's browser land on the
        // callback with the attacker's code and state. The victim's browser does not hold
        // the attacker's binding cookie, so the request must not resolve there.
        BoundedAuthorizationRequestRepository repository = new BoundedAuthorizationRequestRepository();
        MockHttpServletRequest attackers = start(repository, "state-1");
        MockHttpServletRequest victimsOwn = start(repository, "state-2");

        assertThat(repository.loadAuthorizationRequest(callback("state-1")))
                .as("a callback with no binding cookie").isNull();
        assertThat(repository.removeAuthorizationRequest(callback("state-1"), response()))
                .as("a callback with no binding cookie").isNull();

        MockHttpServletRequest otherBrowser = callback("state-1");
        otherBrowser.setCookies(victimsOwn.getCookies());
        assertThat(repository.removeAuthorizationRequest(otherBrowser, response()))
                .as("a callback carrying another login's binding cookie").isNull();

        MockHttpServletRequest forged = callback("state-1");
        forged.setCookies(new Cookie(BoundedAuthorizationRequestRepository.SECURE_COOKIE_NAME, "forged"));
        assertThat(repository.removeAuthorizationRequest(forged, response()))
                .as("a callback carrying a made-up binding cookie").isNull();

        assertThat(repository.removeAuthorizationRequest(attackers, response()))
                .as("the browser that started it can still finish it").isNotNull();
    }

    @Test
    void anUnknownStateResolvesToNothing() {
        BoundedAuthorizationRequestRepository repository = new BoundedAuthorizationRequestRepository();
        assertThat(repository.loadAuthorizationRequest(callback("never-saved"))).isNull();
        assertThat(repository.removeAuthorizationRequest(callback("never-saved"), response())).isNull();
        // A request with no state parameter at all must not throw either.
        assertThat(repository.loadAuthorizationRequest(new MockHttpServletRequest())).isNull();
    }

    @Test
    void aCancelledStartClearsThePendingRequest() {
        // Spring calls save(null, ...) to cancel a start; the request must not linger.
        BoundedAuthorizationRequestRepository repository = new BoundedAuthorizationRequestRepository();
        MockHttpServletRequest callback = start(repository, "state-1");
        repository.saveAuthorizationRequest(null, callback, response());

        assertThat(repository.loadAuthorizationRequest(callback)).isNull();
    }

    @Test
    void theStoreEvictsTheOldestPastItsCap() {
        BoundedAuthorizationRequestRepository repository = new BoundedAuthorizationRequestRepository();
        MockHttpServletRequest first = start(repository, "state-0");
        MockHttpServletRequest last = first;
        for (int i = 1; i <= BoundedAuthorizationRequestRepository.MAX_PENDING; i++) {
            last = start(repository, "state-" + i);
        }

        assertThat(repository.loadAuthorizationRequest(first))
                .as("the oldest entry is evicted").isNull();
        assertThat(repository.loadAuthorizationRequest(last))
                .as("the newest entry is kept").isNotNull();
    }

    @Test
    void oneClientPastItsShareReplacesOnlyItsOwnOldest() {
        BoundedAuthorizationRequestRepository repository = new BoundedAuthorizationRequestRepository();
        MockHttpServletRequest other = start(repository, "other", "198.51.100.7");
        List<MockHttpServletRequest> own = new ArrayList<>();
        for (int i = 0; i <= BoundedAuthorizationRequestRepository.MAX_PENDING_PER_CLIENT; i++) {
            own.add(start(repository, "own-" + i));
        }

        assertThat(repository.loadAuthorizationRequest(own.get(0))).as("its oldest went").isNull();
        assertThat(repository.loadAuthorizationRequest(own.get(1))).as("its second oldest stays").isNotNull();
        assertThat(repository.loadAuthorizationRequest(own.getLast())).isNotNull();

        for (int i = 0; i <= BoundedAuthorizationRequestRepository.MAX_PENDING; i++) {
            start(repository, "more-" + i);
        }
        assertThat(repository.loadAuthorizationRequest(other)).as("another client's sign-in is untouched").isNotNull();
    }

    @Test
    void aFullStoreDropsTheOldestOfTheClientHoldingTheMost() {
        BoundedAuthorizationRequestRepository repository = new BoundedAuthorizationRequestRepository();
        MockHttpServletRequest single = start(repository, "single", "198.51.100.7");
        MockHttpServletRequest firstOfTwo = start(repository, "two-a", "198.51.100.8");
        MockHttpServletRequest secondOfTwo = start(repository, "two-b", "198.51.100.8");
        for (int i = 3; i < BoundedAuthorizationRequestRepository.MAX_PENDING; i++) {
            start(repository, "filler-" + i, "client-" + i);
        }
        assertThat(repository.loadAuthorizationRequest(firstOfTwo)).as("the store is exactly full").isNotNull();

        MockHttpServletRequest newcomer = start(repository, "newcomer", "192.0.2.1");

        assertThat(repository.loadAuthorizationRequest(newcomer)).isNotNull();
        assertThat(repository.loadAuthorizationRequest(firstOfTwo)).isNull();
        assertThat(repository.loadAuthorizationRequest(secondOfTwo)).isNotNull();
        assertThat(repository.loadAuthorizationRequest(single)).as("the oldest entry of all stays").isNotNull();
    }

    @Test
    void aFullStoreDropsWhatHasExpiredFirst() {
        TestClock clock = new TestClock();
        BoundedAuthorizationRequestRepository repository =
                new BoundedAuthorizationRequestRepository(clock, true, HttpServletRequest::getRemoteAddr);
        for (int i = 0; i < BoundedAuthorizationRequestRepository.MAX_PENDING - 2; i++) {
            start(repository, "old-" + i, "client-" + i);
        }
        clock.advance(BoundedAuthorizationRequestRepository.TTL.plusSeconds(1));
        MockHttpServletRequest first = start(repository, "a", "198.51.100.7");
        MockHttpServletRequest second = start(repository, "b", "198.51.100.7");

        start(repository, "c", "192.0.2.1");

        assertThat(repository.loadAuthorizationRequest(first)).as("the biggest live holder keeps both").isNotNull();
        assertThat(repository.loadAuthorizationRequest(second)).isNotNull();
    }

    @Test
    void aPendingRequestExpiresAfterItsTtl() {
        TestClock clock = new TestClock();
        BoundedAuthorizationRequestRepository repository = new BoundedAuthorizationRequestRepository(clock, true, HttpServletRequest::getRemoteAddr);
        MockHttpServletRequest callback = start(repository, "state-1");

        clock.advance(BoundedAuthorizationRequestRepository.TTL.plusSeconds(1));

        assertThat(repository.loadAuthorizationRequest(callback))
                .as("a request older than the TTL is gone").isNull();
    }

    /** A clock the test moves by hand, so the TTL can be crossed without waiting. */
    private static final class TestClock extends Clock {

        private Instant now = Instant.parse("2026-01-01T00:00:00Z");

        @Override
        public ZoneId getZone() {
            return ZoneOffset.UTC;
        }

        @Override
        public Clock withZone(ZoneId zone) {
            return this;
        }

        @Override
        public Instant instant() {
            return now;
        }

        void advance(Duration by) {
            now = now.plus(by);
        }
    }

    @Test
    void aHomeScreenStartResolvesOnceInAnotherBrowserMarkedAsFinishedElsewhere() {
        BoundedAuthorizationRequestRepository repository = new BoundedAuthorizationRequestRepository();
        MockHttpServletRequest start = new MockHttpServletRequest();
        start.setParameter(BoundedAuthorizationRequestRepository.APP_PARAMETER, "");
        MockHttpServletResponse started = response();
        repository.saveAuthorizationRequest(request("state-1"), start, started);
        MockHttpServletRequest app = new MockHttpServletRequest();
        app.setCookies(started.getCookie(BoundedAuthorizationRequestRepository.SECURE_COOKIE_NAME));

        MockHttpServletRequest elsewhere = callback("state-1");
        assertThat(repository.removeAuthorizationRequest(elsewhere, response())).isNotNull();
        assertThat(elsewhere.getAttribute(BoundedAuthorizationRequestRepository.FINISHED_ELSEWHERE))
                .as("names the browser that started it")
                .isEqualTo(BoundedAuthorizationRequestRepository.starterOf(app, true));
        assertThat(repository.removeAuthorizationRequest(callback("state-1"), response())).isNull();
    }

    @Test
    void aHomeScreenStartThatComesBackIsNotMarked() {
        BoundedAuthorizationRequestRepository repository = new BoundedAuthorizationRequestRepository();
        MockHttpServletRequest start = new MockHttpServletRequest();
        start.setParameter(BoundedAuthorizationRequestRepository.APP_PARAMETER, "");
        MockHttpServletResponse started = response();
        repository.saveAuthorizationRequest(request("state-1"), start, started);

        MockHttpServletRequest back = callback("state-1");
        back.setCookies(started.getCookie(BoundedAuthorizationRequestRepository.SECURE_COOKIE_NAME));
        assertThat(repository.removeAuthorizationRequest(back, response())).isNotNull();
        assertThat(back.getAttribute(BoundedAuthorizationRequestRepository.FINISHED_ELSEWHERE)).isNull();
    }
}
