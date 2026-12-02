package com.flighttracker.config;

import jakarta.servlet.http.Cookie;
import jakarta.servlet.http.HttpServletRequest;
import jakarta.servlet.http.HttpServletResponse;
import org.springframework.http.HttpHeaders;
import org.springframework.http.ResponseCookie;
import org.springframework.security.oauth2.client.web.AuthorizationRequestRepository;
import org.springframework.security.oauth2.core.endpoint.OAuth2AuthorizationRequest;
import org.springframework.security.oauth2.core.endpoint.OAuth2ParameterNames;

import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.security.SecureRandom;
import java.time.Clock;
import java.time.Duration;
import java.util.Base64;
import java.util.LinkedHashMap;
import java.util.Map;

/**
 * Keeps a pending OAuth authorization request out of the HTTP session
 * (security: section9-hq #404, H3).
 *
 * <p>Spring's default {@code HttpSessionOAuth2AuthorizationRequestRepository}
 * writes the authorization request into the session, so a bare
 * {@code GET /oauth2/authorization/*} creates one. Sessions here idle for 24h
 * and there is no cap, so a client that only ever starts the flow grows the
 * heap by one session per call. This repository holds the request in a small,
 * TTL-bounded, in-memory map keyed by its {@code state} instead, so starting a
 * login creates no session at all — a session appears only once a login
 * actually succeeds.
 *
 * <p>Bounded on purpose: the map holds at most {@link #MAX_PENDING} entries and
 * an entry older than {@link #TTL} is dropped, so the store cannot grow without
 * limit however many starts arrive. An evicted or expired request costs the
 * client only a retry: the {@code state} it sends back no longer resolves, so
 * the login fails cleanly to the SPA's {@code /?error}. This is a single-process
 * app (one JVM behind the tunnel), so nothing needs the store to be shared.
 *
 * <p>Bound to the browser that started it. Spring's session-backed store only
 * resolves a request for the session that saved it; keyed by {@code state} alone,
 * a callback opened in any browser would resolve, so an attacker could start a
 * login and have a victim's browser finish it, signing the victim in to the
 * attacker's account (login CSRF). So starting a login also sets
 * {@link #COOKIE_NAME}, a random nonce in a short-lived, HttpOnly,
 * {@code SameSite=Lax} cookie scoped to the callback path; only its SHA-256 is
 * stored, and a callback resolves only when it carries the matching cookie. The
 * cookie is cleared once the callback consumes the request. No session is involved.
 *
 * <p>Sign-in handoff (section9-hq #485). A login started in the iOS home-screen app may
 * come back in a Safari sheet or Safari, which have their own cookie jars and so no
 * binding cookie. When the start carried a valid handoff ({@link SignInHandoffStore#attach}:
 * the {@code handoff} id <em>and</em> its secret cookie), the pending request remembers it,
 * and a callback without the binding cookie still resolves — but marked with
 * {@link #HANDOFF_ATTRIBUTE}, so the code is exchanged to complete the handoff and that
 * context is never signed in ({@link ProfileSecurityConfig}). A callback with the binding
 * cookie behaves as before.
 */
public class BoundedAuthorizationRequestRepository implements AuthorizationRequestRepository<OAuth2AuthorizationRequest> {

    /** Cap on pending requests; the least-recently-used is evicted past this. */
    static final int MAX_PENDING = 1_000;

    /** A pending request older than this is dead; the login it belongs to has long since failed. */
    static final Duration TTL = Duration.ofMinutes(10);

    /** The cookie that binds a pending request to the browser that started the login. */
    static final String COOKIE_NAME = "FT_OAUTH_BIND";

    /** Sent only to the provider's callback ({@code /login/oauth2/code/*}). */
    static final String COOKIE_PATH = "/login/oauth2/code";

    /**
     * Set on a callback that resolved through a handoff rather than the binding cookie:
     * its value is the handoff id, and the login must complete that handoff, not sign in.
     */
    static final String HANDOFF_ATTRIBUTE = BoundedAuthorizationRequestRepository.class.getName() + ".handoff";

    private static final SecureRandom RANDOM = new SecureRandom();

    private final Clock clock;
    private final boolean secureCookie;
    private final SignInHandoffStore handoffs;
    private final Map<String, Pending> pending = new LinkedHashMap<>(16, 0.75f, true) {
        @Override
        protected boolean removeEldestEntry(Map.Entry<String, Pending> eldest) {
            return size() > MAX_PENDING;
        }
    };

    public BoundedAuthorizationRequestRepository() {
        this(true);
    }

    /** @param secureCookie whether the binding cookie is {@code Secure}, as the session cookie is */
    public BoundedAuthorizationRequestRepository(boolean secureCookie) {
        this(Clock.systemUTC(), secureCookie, null);
    }

    /** @param handoffs the sign-in handoffs a start may attach, or {@code null} for none */
    public BoundedAuthorizationRequestRepository(boolean secureCookie, SignInHandoffStore handoffs) {
        this(Clock.systemUTC(), secureCookie, handoffs);
    }

    BoundedAuthorizationRequestRepository(Clock clock, boolean secureCookie) {
        this(clock, secureCookie, null);
    }

    BoundedAuthorizationRequestRepository(Clock clock, boolean secureCookie, SignInHandoffStore handoffs) {
        this.clock = clock;
        this.secureCookie = secureCookie;
        this.handoffs = handoffs;
    }

    /** The request this browser started with this {@code state}, without consuming it. */
    @Override
    public synchronized OAuth2AuthorizationRequest loadAuthorizationRequest(HttpServletRequest request) {
        String state = state(request);
        Pending entry = state == null ? null : pending.get(state);
        if (entry == null) {
            return null;
        }
        if (isExpired(entry)) {
            pending.remove(state);
            return null;
        }
        return startedBy(request, entry) ? entry.request() : null;
    }

    /**
     * Records the request a redirect is about to send and sets the binding cookie,
     * or clears it when the redirect is cancelled ({@code authorizationRequest} is
     * {@code null}). A request with no {@code state} is not stored: without one a
     * later callback cannot be matched to it, and the resolver always generates one.
     */
    @Override
    public synchronized void saveAuthorizationRequest(OAuth2AuthorizationRequest authorizationRequest,
            HttpServletRequest request, HttpServletResponse response) {
        String state = authorizationRequest == null ? state(request) : authorizationRequest.getState();
        if (state == null) {
            return;
        }
        if (authorizationRequest == null) {
            Pending entry = pending.get(state);
            if (entry != null && startedBy(request, entry)) {
                pending.remove(state);
                setCookie(response, "", Duration.ZERO);
            }
            return;
        }
        byte[] bytes = new byte[32];
        RANDOM.nextBytes(bytes);
        String nonce = Base64.getUrlEncoder().withoutPadding().encodeToString(bytes);
        String handoffId = handoffs == null ? null : handoffs.attach(request);
        pending.put(state, new Pending(authorizationRequest, sha256(nonce), clock.millis(), handoffId));
        setCookie(response, nonce, TTL);
    }

    /**
     * The request this browser started with this {@code state}, consumed once, and
     * the binding cookie cleared. A callback from any other browser resolves to
     * nothing and leaves the pending request alone — unless the request carries a
     * handoff: then it is consumed too and the callback is marked with
     * {@link #HANDOFF_ATTRIBUTE}, so it completes the handoff without signing in.
     */
    @Override
    public synchronized OAuth2AuthorizationRequest removeAuthorizationRequest(HttpServletRequest request,
            HttpServletResponse response) {
        String state = state(request);
        Pending entry = state == null ? null : pending.get(state);
        if (entry == null) {
            return null;
        }
        if (startedBy(request, entry)) {
            pending.remove(state);
            setCookie(response, "", Duration.ZERO);
        } else if (entry.handoffId() != null) {
            pending.remove(state);
            request.setAttribute(HANDOFF_ATTRIBUTE, entry.handoffId());
        } else {
            return null;
        }
        return isExpired(entry) ? null : entry.request();
    }

    private static String state(HttpServletRequest request) {
        return request.getParameter(OAuth2ParameterNames.STATE);
    }

    /** Whether the request carries the binding cookie this pending request was saved with. */
    private static boolean startedBy(HttpServletRequest request, Pending entry) {
        Cookie[] cookies = request.getCookies();
        if (cookies == null) {
            return false;
        }
        for (Cookie cookie : cookies) {
            if (COOKIE_NAME.equals(cookie.getName())
                    && MessageDigest.isEqual(sha256(cookie.getValue()), entry.nonceHash())) {
                return true;
            }
        }
        return false;
    }

    private void setCookie(HttpServletResponse response, String value, Duration maxAge) {
        if (response == null) {
            return;
        }
        ResponseCookie cookie = ResponseCookie.from(COOKIE_NAME, value)
                .path(COOKIE_PATH)
                .maxAge(maxAge)
                .httpOnly(true)
                .secure(secureCookie)
                .sameSite("Lax")
                .build();
        response.addHeader(HttpHeaders.SET_COOKIE, cookie.toString());
    }

    private static byte[] sha256(String value) {
        try {
            return MessageDigest.getInstance("SHA-256").digest(value.getBytes(StandardCharsets.UTF_8));
        } catch (NoSuchAlgorithmException ex) {
            throw new IllegalStateException("SHA-256 is always available", ex);
        }
    }

    private boolean isExpired(Pending entry) {
        return clock.millis() - entry.savedAtMillis() > TTL.toMillis();
    }

    /**
     * One stored authorization request, the hash of its binding nonce, the instant it was
     * saved, and the sign-in handoff its start carried ({@code null} for none).
     */
    private record Pending(OAuth2AuthorizationRequest request, byte[] nonceHash, long savedAtMillis,
            String handoffId) {
    }
}
