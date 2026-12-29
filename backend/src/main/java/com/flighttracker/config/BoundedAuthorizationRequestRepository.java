package com.flighttracker.config;

import jakarta.servlet.http.Cookie;
import jakarta.servlet.http.HttpServletRequest;
import jakarta.servlet.http.HttpServletResponse;
import org.springframework.http.HttpHeaders;
import org.springframework.http.ResponseCookie;
import org.springframework.security.oauth2.client.web.AuthorizationRequestRepository;
import org.springframework.security.oauth2.core.endpoint.OAuth2AuthorizationRequest;
import org.springframework.security.oauth2.core.endpoint.OAuth2ParameterNames;
import org.springframework.web.util.WebUtils;

import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.security.SecureRandom;
import java.time.Clock;
import java.time.Duration;
import java.util.Base64;
import java.util.Collections;
import java.util.HexFormat;
import java.util.Iterator;
import java.util.LinkedHashMap;
import java.util.Map;
import java.util.function.Function;

/**
 * Keeps a pending OAuth authorization request out of the HTTP session
 * (security: section9-hq #404, H3).
 *
 * <p>Spring's default {@code HttpSessionOAuth2AuthorizationRequestRepository}
 * writes the authorization request into the session, so a bare
 * {@code GET /oauth2/authorization/*} creates one, with no cap, so
 * a client that only ever starts the flow grows the heap by one session per call. This repository holds the request in a small,
 * TTL-bounded, in-memory map keyed by its {@code state} instead, so starting a
 * login creates no session at all — a session appears only once a login
 * actually succeeds.
 *
 * <p>Bounded on purpose: the map holds at most {@link #MAX_PENDING} entries, of which
 * at most {@link #MAX_PENDING_PER_CLIENT} for one client, and an entry older than
 * {@link #TTL} is dropped, so the store cannot grow without limit however many starts
 * arrive. A client past its share replaces its own oldest entry; a full store drops
 * what has expired and then the oldest entry of the client that holds the most.
 * The client is kept only as a salted hash. An evicted or expired request costs the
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
 * {@code SameSite=Lax} cookie; only its SHA-256 is
 * stored, and a callback resolves only when it carries the matching cookie. The
 * cookie is cleared once the callback consumes the request. No session is involved.
 *
 * <p>One exception, for the iPhone home-screen app, whose sign-in can come back in Safari
 * without that cookie: a login started with {@link #APP_PARAMETER} still resolves there,
 * marked {@link #FINISHED_ELSEWHERE}. The success handler must then never sign that
 * browser in; it shows a code instead ({@link SignInCodes}).
 */
public class BoundedAuthorizationRequestRepository implements AuthorizationRequestRepository<OAuth2AuthorizationRequest> {

    /** Cap on pending requests, all clients together. */
    static final int MAX_PENDING = 1_000;

    /** One client's share of the cap. Roomy, because people behind one shared address count as one. */
    static final int MAX_PENDING_PER_CLIENT = 50;

    /** A pending request older than this is dead; the login it belongs to has long since failed. */
    static final Duration TTL = Duration.ofMinutes(10);

    /** The cookie that binds a pending request to the browser that started the login. */
    static final String COOKIE_NAME = "FT_OAUTH_BIND";

    /**
     * Over https the cookie is {@code __Host-FT_OAUTH_BIND}, for the reason
     * {@link SessionCookie} gives: only this very host can set it. That prefix needs
     * {@code Path=/}. Plain-http development keeps the bare name.
     */
    static final String SECURE_COOKIE_NAME = "__Host-" + COOKIE_NAME;

    /** On {@code /oauth2/authorization/*}: the home-screen app is starting this login. */
    static final String APP_PARAMETER = "app";

    /** Request attribute: this callback is not in the browser that started the login. Its value is that browser's key. */
    static final String FINISHED_ELSEWHERE = BoundedAuthorizationRequestRepository.class.getName() + ".elsewhere";

    private static final SecureRandom RANDOM = new SecureRandom();

    private final Clock clock;
    private final boolean secureCookie;
    private final Function<HttpServletRequest, String> clientKey;
    private final String clientSalt = nonce();
    /** By {@code state}, oldest first. */
    private final Map<String, Pending> pending = new LinkedHashMap<>();

    public BoundedAuthorizationRequestRepository() {
        this(Clock.systemUTC(), true, HttpServletRequest::getRemoteAddr);
    }

    /**
     * @param secureCookie whether the binding cookie is {@code Secure}, as the session cookie is
     * @param clientKey    the client a request comes from, as the rate limits key it
     */
    public BoundedAuthorizationRequestRepository(boolean secureCookie, Function<HttpServletRequest, String> clientKey) {
        this(Clock.systemUTC(), secureCookie, clientKey);
    }

    BoundedAuthorizationRequestRepository(Clock clock, boolean secureCookie,
            Function<HttpServletRequest, String> clientKey) {
        this.clock = clock;
        this.secureCookie = secureCookie;
        this.clientKey = clientKey;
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
                setCookie(response, "", Duration.ZERO, secureCookie);
            }
            return;
        }
        String nonce = nonce();
        String client = HexFormat.of().formatHex(sha256(clientSalt + clientKey.apply(request)));
        pending.remove(state);
        makeRoom(client);
        pending.put(state, new Pending(authorizationRequest, sha256(nonce), clock.millis(), client,
                request.getParameter(APP_PARAMETER) != null));
        setCookie(response, nonce, TTL, secureCookie);
    }

    /** Leaves room for one more entry of this client, within its share and the total cap. */
    private void makeRoom(String client) {
        if (countFor(client) >= MAX_PENDING_PER_CLIENT) {
            removeOldestOf(client);
        }
        if (pending.size() >= MAX_PENDING) {
            pending.values().removeIf(this::isExpired);
        }
        if (pending.size() >= MAX_PENDING) {
            Map<String, Integer> counts = new LinkedHashMap<>();
            pending.values().forEach(entry -> counts.merge(entry.client(), 1, Integer::sum));
            removeOldestOf(Collections.max(counts.entrySet(), Map.Entry.comparingByValue()).getKey());
        }
    }

    private long countFor(String client) {
        return pending.values().stream().filter(entry -> entry.client().equals(client)).count();
    }

    private void removeOldestOf(String client) {
        Iterator<Pending> entries = pending.values().iterator();
        while (entries.hasNext()) {
            if (entries.next().client().equals(client)) {
                entries.remove();
                return;
            }
        }
    }

    private static String nonce() {
        byte[] bytes = new byte[32];
        RANDOM.nextBytes(bytes);
        return Base64.getUrlEncoder().withoutPadding().encodeToString(bytes);
    }

    /**
     * The request this browser started with this {@code state}, consumed once, and
     * the binding cookie cleared. A callback from any other browser resolves to
     * nothing and leaves the pending request alone, unless the home-screen app started it:
     * then it resolves once, marked {@link #FINISHED_ELSEWHERE}.
     */
    @Override
    public synchronized OAuth2AuthorizationRequest removeAuthorizationRequest(HttpServletRequest request,
            HttpServletResponse response) {
        String state = state(request);
        Pending entry = state == null ? null : pending.get(state);
        if (entry == null) {
            return null;
        }
        boolean here = startedBy(request, entry);
        if (!here && !entry.fromApp()) {
            return null;
        }
        pending.remove(state);
        if (here) {
            setCookie(response, "", Duration.ZERO, secureCookie);
        } else {
            request.setAttribute(FINISHED_ELSEWHERE, HexFormat.of().formatHex(entry.nonceHash()));
        }
        return isExpired(entry) ? null : entry.request();
    }

    /** The {@link #FINISHED_ELSEWHERE} key of the browser that sent this request; null without the cookie. */
    static String starterOf(HttpServletRequest request, boolean secureCookie) {
        Cookie cookie = WebUtils.getCookie(request, cookieName(secureCookie));
        return cookie == null ? null : HexFormat.of().formatHex(sha256(cookie.getValue()));
    }

    private static String state(HttpServletRequest request) {
        return request.getParameter(OAuth2ParameterNames.STATE);
    }

    /** Whether the request carries the binding cookie this pending request was saved with. */
    private boolean startedBy(HttpServletRequest request, Pending entry) {
        Cookie[] cookies = request.getCookies();
        if (cookies == null) {
            return false;
        }
        for (Cookie cookie : cookies) {
            if (cookieName(secureCookie).equals(cookie.getName())
                    && MessageDigest.isEqual(sha256(cookie.getValue()), entry.nonceHash())) {
                return true;
            }
        }
        return false;
    }

    private static String cookieName(boolean secureCookie) {
        return secureCookie ? SECURE_COOKIE_NAME : COOKIE_NAME;
    }

    static void setCookie(HttpServletResponse response, String value, Duration maxAge, boolean secureCookie) {
        if (response == null) {
            return;
        }
        ResponseCookie cookie = ResponseCookie.from(cookieName(secureCookie), value)
                .path("/")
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

    /** One stored authorization request, the hash of its binding nonce, when it was saved and whose it is. */
    private record Pending(OAuth2AuthorizationRequest request, byte[] nonceHash, long savedAtMillis, String client,
            boolean fromApp) {
    }
}
