package com.flighttracker.config;

import jakarta.servlet.http.HttpServletRequest;
import org.springframework.security.core.Authentication;

import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.SecureRandom;
import java.time.Clock;
import java.time.Duration;
import java.util.LinkedHashMap;
import java.util.Map;

/**
 * Finishes a sign-in that was started in the iPhone home-screen app but came back in
 * Safari, which has its own cookies.
 *
 * <pre>
 * app     GET /oauth2/authorization/{provider}?app     keeps the binding cookie
 * Safari  GET /login/oauth2/code/{provider}            no such cookie: shown a code, not signed in
 * app     POST /api/auth/claim {"code": "…"}           cookie and code together: signed in
 * </pre>
 *
 * <p>The person carries the code across because nothing else shows that both ends are
 * the same person. The cookie says which sign-in is meant; the code says who finished it.
 * Neither is enough alone.
 *
 * <p>A code works once, for {@link #TTL}, and allows {@link #MAX_TRIES} wrong answers.
 * Held in memory (one JVM), at most {@link #MAX_WAITING}, oldest dropped first.
 */
public class SignInCodes {

    static final int MAX_WAITING = 1_000;
    static final int MAX_TRIES = 5;
    static final Duration TTL = Duration.ofMinutes(5);
    static final int DIGITS = 8;

    private static final SecureRandom RANDOM = new SecureRandom();

    /** What a claim came to. */
    public enum Outcome { SIGNED_IN, WRONG_CODE, NOTHING_WAITING }

    /** @param login who finished the sign-in; only with {@link Outcome#SIGNED_IN} */
    public record Claim(Outcome outcome, Authentication login) {
    }

    private final Clock clock;
    private final boolean secureCookie;
    /** By the hash of the binding cookie of the browser that started the sign-in, oldest first. */
    private final Map<String, Waiting> waiting = new LinkedHashMap<>() {
        @Override
        protected boolean removeEldestEntry(Map.Entry<String, Waiting> eldest) {
            return size() > MAX_WAITING;
        }
    };

    SignInCodes(Clock clock, boolean secureCookie) {
        this.clock = clock;
        this.secureCookie = secureCookie;
    }

    /** Keeps a finished sign-in for the browser that started it, and returns the code that releases it. */
    synchronized String issue(String starter, Authentication login) {
        waiting.values().removeIf(this::isExpired);
        String code = ("%0" + DIGITS + "d").formatted(RANDOM.nextInt((int) Math.pow(10, DIGITS)));
        waiting.put(starter, new Waiting(login, code, clock.millis(), 0));
        return code;
    }

    /** The sign-in this browser started, if {@code code} is the one shown where it finished. */
    public Claim claim(HttpServletRequest request, String code) {
        String starter = BoundedAuthorizationRequestRepository.starterOf(request, secureCookie);
        return claim(starter, code == null ? "" : code.replaceAll("[\\s-]", ""));
    }

    synchronized Claim claim(String starter, String code) {
        Waiting entry = starter == null ? null : waiting.get(starter);
        if (entry == null || isExpired(entry)) {
            waiting.remove(starter);
            return new Claim(Outcome.NOTHING_WAITING, null);
        }
        if (MessageDigest.isEqual(utf8(code), utf8(entry.code()))) {
            waiting.remove(starter);
            return new Claim(Outcome.SIGNED_IN, entry.login());
        }
        if (entry.wrong() + 1 >= MAX_TRIES) {
            waiting.remove(starter);
            return new Claim(Outcome.NOTHING_WAITING, null);
        }
        waiting.replace(starter, new Waiting(entry.login(), entry.code(), entry.issuedAtMillis(), entry.wrong() + 1));
        return new Claim(Outcome.WRONG_CODE, null);
    }

    synchronized int size() {
        return waiting.size();
    }

    private boolean isExpired(Waiting entry) {
        return clock.millis() - entry.issuedAtMillis() > TTL.toMillis();
    }

    private static byte[] utf8(String value) {
        return value.getBytes(StandardCharsets.UTF_8);
    }

    private record Waiting(Authentication login, String code, long issuedAtMillis, int wrong) {
        /** Keeps the code out of logs. */
        @Override
        public String toString() {
            return "Waiting";
        }
    }
}
