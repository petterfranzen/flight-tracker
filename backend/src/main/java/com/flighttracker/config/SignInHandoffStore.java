package com.flighttracker.config;

import jakarta.servlet.http.Cookie;
import jakarta.servlet.http.HttpServletRequest;
import org.springframework.http.ResponseCookie;
import org.springframework.security.core.Authentication;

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
 * One-time sign-in handoffs (section9-hq #485): lets the app that started a login
 * end up signed in when the provider's callback lands in another browser context
 * with its own cookie jar (on iOS, the home-screen app vs. a Safari sheet or Safari).
 *
 * <ol>
 *   <li>{@code POST /api/auth/start} makes a handoff: a public id and a random secret.
 *       The app's own jar gets {@link #COOKIE_NAME} = {@code <id>.<secret>}
 *       (HttpOnly, {@code SameSite=Strict}, {@code Secure}, {@code Path=/}, no
 *       {@code Domain}, {@link #TTL}); the id is returned. The {@code __Host-} prefix
 *       makes the browser refuse that cookie from anywhere but this host, so a sibling
 *       subdomain cannot plant its own secret in the app's jar.</li>
 *   <li>{@code /oauth2/authorization/{provider}?handoff=<id>}, opened in the app, attaches
 *       the handoff to the pending authorization request — only when the same request
 *       carries the matching cookie ({@link #attach}). The id alone attaches nothing.</li>
 *   <li>A callback that arrives without the pending request's {@code FT_OAUTH_BIND}
 *       cookie, but whose request carries an attached handoff, exchanges the code and
 *       {@link #complete completes} the handoff with the resolved login instead of
 *       signing that context in.</li>
 *   <li>{@code POST /api/auth/claim} from the app, with the cookie, {@link #claim claims}
 *       the completed login once; the controller then creates the session in the app's jar.</li>
 * </ol>
 *
 * <p>Login CSRF: completing a handoff never signs anyone in, and a claim needs the
 * secret, which only the jar that called start holds (HttpOnly, never in a URL). An
 * attacker who learns a victim's id cannot attach it to their own login, and an attacker's
 * own completed handoff can be claimed only with the attacker's secret.
 *
 * <p>In memory, bounded to {@link #MAX_PENDING} entries (least recently used evicted)
 * and {@link #TTL} from start, like {@link BoundedAuthorizationRequestRepository}. Only
 * the SHA-256 of each secret is kept. Single JVM, so nothing needs sharing.
 */
public class SignInHandoffStore {

    static final int MAX_PENDING = 1_000;

    /** A handoff must be completed and claimed within this long of its start. */
    public static final Duration TTL = Duration.ofMinutes(5);

    public static final String COOKIE_NAME = "__Host-FT_HANDOFF";

    /**
     * The name used when cookies are not {@code Secure} (local http runs and the http test
     * harness, {@code server.servlet.session.cookie.secure=false}): a browser rejects a
     * {@code __Host-} cookie without {@code Secure}, so there the prefix is dropped.
     */
    public static final String INSECURE_COOKIE_NAME = "FT_HANDOFF";

    /** Sent to the authorization start and to the claim, so it is scoped to the whole app. */
    static final String COOKIE_PATH = "/";

    /** The query parameter of the authorization start that names the handoff. */
    static final String PARAMETER = "handoff";

    private static final SecureRandom RANDOM = new SecureRandom();

    private final Clock clock;
    private final boolean secureCookie;
    private final String cookieName;
    private final Map<String, Entry> handoffs = new LinkedHashMap<>(16, 0.75f, true) {
        @Override
        protected boolean removeEldestEntry(Map.Entry<String, Entry> eldest) {
            return size() > MAX_PENDING;
        }
    };

    public SignInHandoffStore(Clock clock, boolean secureCookie) {
        this.clock = clock;
        this.secureCookie = secureCookie;
        this.cookieName = secureCookie ? COOKIE_NAME : INSECURE_COOKIE_NAME;
    }

    /** {@link #COOKIE_NAME}, or {@link #INSECURE_COOKIE_NAME} when cookies are not {@code Secure}. */
    public String cookieName() {
        return cookieName;
    }

    /** A new handoff: its public id and the cookie value ({@code <id>.<secret>}) for the starting jar. */
    public synchronized Started start() {
        String id = randomToken();
        String secret = randomToken();
        handoffs.put(id, new Entry(sha256(secret), clock.millis(), null));
        return new Started(id, id + "." + secret);
    }

    /**
     * Whether the authorization start {@code request} may carry handoff {@code id}: the
     * request names it and carries its cookie, and it is live and not yet completed.
     * Returns the id to keep with the pending authorization request, or {@code null}.
     */
    synchronized String attach(HttpServletRequest request) {
        String id = request.getParameter(PARAMETER);
        Entry entry = owned(request);
        if (id == null || entry == null || !id.equals(idOf(request)) || entry.authentication() != null) {
            return null;
        }
        return id;
    }

    /** Records the login that completed handoff {@code id}; false when it is gone, expired or already completed. */
    synchronized boolean complete(String id, Authentication authentication) {
        Entry entry = live(id);
        if (entry == null || entry.authentication() != null) {
            return false;
        }
        handoffs.put(id, new Entry(entry.secretHash(), entry.startedAtMillis(), authentication));
        return true;
    }

    /**
     * The completed login of the handoff whose cookie {@code request} carries, burned so
     * it is claimed once; {@code null} when the cookie is missing or wrong, or the handoff
     * is unknown, expired or not completed yet (that last one stays claimable).
     */
    public synchronized Authentication claim(HttpServletRequest request) {
        Entry entry = owned(request);
        if (entry == null || entry.authentication() == null) {
            return null;
        }
        handoffs.remove(idOf(request));
        return entry.authentication();
    }

    /** The handoff cookie with {@code value}, or a clearing one for an empty value. */
    public ResponseCookie cookie(String value) {
        return ResponseCookie.from(cookieName, value)
                .path(COOKIE_PATH)
                .maxAge(value.isEmpty() ? Duration.ZERO : TTL)
                .httpOnly(true)
                .secure(secureCookie)
                .sameSite("Strict")
                .build();
    }

    /** The live entry whose secret the request's cookie proves, or {@code null}. A wrong secret changes nothing. */
    private Entry owned(HttpServletRequest request) {
        String value = cookieValue(request);
        int dot = value == null ? -1 : value.indexOf('.');
        if (dot < 0) {
            return null;
        }
        Entry entry = live(value.substring(0, dot));
        if (entry == null || !MessageDigest.isEqual(sha256(value.substring(dot + 1)), entry.secretHash())) {
            return null;
        }
        return entry;
    }

    private Entry live(String id) {
        Entry entry = handoffs.get(id);
        if (entry != null && clock.millis() - entry.startedAtMillis() > TTL.toMillis()) {
            handoffs.remove(id);
            return null;
        }
        return entry;
    }

    private String idOf(HttpServletRequest request) {
        String value = cookieValue(request);
        int dot = value == null ? -1 : value.indexOf('.');
        return dot < 0 ? null : value.substring(0, dot);
    }

    private String cookieValue(HttpServletRequest request) {
        Cookie[] cookies = request.getCookies();
        if (cookies == null) {
            return null;
        }
        for (Cookie cookie : cookies) {
            if (cookieName.equals(cookie.getName())) {
                return cookie.getValue();
            }
        }
        return null;
    }

    private static String randomToken() {
        byte[] bytes = new byte[32];
        RANDOM.nextBytes(bytes);
        return Base64.getUrlEncoder().withoutPadding().encodeToString(bytes);
    }

    private static byte[] sha256(String value) {
        try {
            return MessageDigest.getInstance("SHA-256").digest(value.getBytes(StandardCharsets.UTF_8));
        } catch (NoSuchAlgorithmException ex) {
            throw new IllegalStateException("SHA-256 is always available", ex);
        }
    }

    /** A started handoff: the id the app passes to the authorization start, and its cookie value. */
    public record Started(String id, String cookieValue) {
    }

    private record Entry(byte[] secretHash, long startedAtMillis, Authentication authentication) {
    }
}
