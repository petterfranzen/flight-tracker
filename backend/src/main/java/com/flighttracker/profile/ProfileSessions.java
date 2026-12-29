package com.flighttracker.profile;

import com.flighttracker.model.Profile;
import com.flighttracker.repository.ProfileSessionRepository;
import com.flighttracker.repository.ProfileSessionRepository.StoredSession;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty;
import org.springframework.dao.DataAccessException;
import org.springframework.scheduling.annotation.Scheduled;
import org.springframework.stereotype.Service;
import org.springframework.transaction.support.TransactionTemplate;

import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.security.SecureRandom;
import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.util.Base64;
import java.util.HexFormat;
import java.util.Optional;
import java.util.regex.Pattern;

/**
 * Signed-in sessions, kept in SQLite so they survive a deploy (section9-hq #577).
 * The table is the only copy: nothing is cached in memory, so deleting a row ends
 * the session at the next request, on every path that can delete one.
 *
 * <p>The browser holds a random 256-bit token; the row holds its SHA-256 and the
 * profile id. A leaked database therefore yields no usable cookie, and an unkeyed
 * hash is enough because the input cannot be guessed.
 *
 * <p>Flag-conditional: with {@code flighttracker.profile.enabled=false} nothing
 * reads or writes the table, the prune included.
 */
@Service
@ConditionalOnProperty(prefix = "flighttracker.profile", name = "enabled", havingValue = "true")
public class ProfileSessions {

    private static final Logger log = LoggerFactory.getLogger(ProfileSessions.class);

    /** The most a session can last, however busy, measured from sign-in. The cookie lives this long too. */
    public static final Duration ABSOLUTE_LIMIT = Duration.ofDays(30);

    /**
     * How long a session lasts unused. Two weeks covers a holiday, so ordinary use
     * never meets it, while a forgotten browser or a copied cookie dies in half the
     * absolute limit (30 idle days would add nothing to that limit).
     */
    static final Duration IDLE_LIMIT = Duration.ofDays(14);

    /** How stale last_used_at may get before a request writes it: one write per hour, not per request. */
    static final Duration TOUCH_AFTER = Duration.ofHours(1);

    /** Browsers signed in to one profile at a time; one more signs the least recently used out. */
    static final int MAX_PER_PROFILE = 10;

    private static final int TOKEN_BYTES = 32;
    /** The only shape {@link #newToken()} makes; anything else is not looked up. */
    private static final Pattern TOKEN = Pattern.compile("[A-Za-z0-9_-]{43}");
    private static final SecureRandom RANDOM = new SecureRandom();

    private final ProfileSessionRepository sessions;
    private final TransactionTemplate transactionTemplate;
    private final Clock clock;

    public ProfileSessions(ProfileSessionRepository sessions, TransactionTemplate transactionTemplate, Clock clock) {
        this.sessions = sessions;
        this.transactionTemplate = transactionTemplate;
        this.clock = clock;
    }

    /** Starts a session for the profile and returns its token, which is not kept here. */
    public String start(Profile profile) {
        return replace(null, profile);
    }

    /**
     * Starts a session for the profile and ends the one {@code previousToken} belongs to, if
     * any. Both happen or neither does: when the new session cannot be stored, the previous
     * one still signs its profile in.
     */
    public String replace(String previousToken, Profile profile) {
        String token = newToken();
        String idHash = hash(token);
        // Writes only, never a read first (see ProfileService.merge).
        transactionTemplate.executeWithoutResult(status -> {
            end(previousToken);
            sessions.insert(idHash, profile.id(), clock.instant());
            sessions.deleteAllBut(idHash, profile.id(), MAX_PER_PROFILE);
        });
        return token;
    }

    /** The profile this token signs in, or empty when it is unknown, ended or past a limit. */
    public Optional<Profile> find(String token) {
        if (!isToken(token)) {
            return Optional.empty();
        }
        String idHash = hash(token);
        Instant now = clock.instant();
        Optional<StoredSession> live = sessions.find(idHash).filter(session -> !isExpired(session, now));
        live.filter(session -> !now.isBefore(session.lastUsedAt().plus(TOUCH_AFTER)))
                .ifPresent(session -> touch(idHash, now));
        return live.map(StoredSession::profile);
    }

    /** Ends the session this token belongs to, if any. */
    public void end(String token) {
        if (isToken(token)) {
            sessions.delete(hash(token));
        }
    }

    /** Expired rows already sign nobody in; this only keeps them from piling up. */
    @Scheduled(fixedDelayString = "PT1H", initialDelayString = "PT1M")
    public void prune() {
        Instant now = clock.instant();
        int deleted = sessions.deleteExpired(now.minus(ABSOLUTE_LIMIT), now.minus(IDLE_LIMIT));
        if (deleted > 0) {
            log.info("profile sessions: deleted {} expired rows", deleted);
        }
    }

    private static boolean isExpired(StoredSession session, Instant now) {
        return !now.isBefore(session.createdAt().plus(ABSOLUTE_LIMIT))
                || !now.isBefore(session.lastUsedAt().plus(IDLE_LIMIT));
    }

    /** A busy database must not fail the request that only wanted to note its use. */
    private void touch(String idHash, Instant now) {
        try {
            sessions.touch(idHash, now);
        } catch (DataAccessException e) {
            log.warn("profile sessions: could not record a session's use", e);
        }
    }

    private static boolean isToken(String token) {
        return token != null && TOKEN.matcher(token).matches();
    }

    private static String newToken() {
        byte[] bytes = new byte[TOKEN_BYTES];
        RANDOM.nextBytes(bytes);
        return Base64.getUrlEncoder().withoutPadding().encodeToString(bytes);
    }

    static String hash(String token) {
        try {
            return HexFormat.of().formatHex(
                    MessageDigest.getInstance("SHA-256").digest(token.getBytes(StandardCharsets.US_ASCII)));
        } catch (NoSuchAlgorithmException e) {
            throw new IllegalStateException("SHA-256 is missing from this JVM", e);
        }
    }
}
