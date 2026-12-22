package com.flighttracker.repository;

import com.flighttracker.model.Profile;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.stereotype.Repository;

import java.time.Instant;
import java.util.Optional;

import static com.flighttracker.repository.Timestamps.fromEpochMilli;
import static com.flighttracker.repository.Timestamps.toEpochMilli;

/**
 * The profile_session table (schema.sql): one row per signed-in browser, keyed by
 * a hash of its cookie value. The limits are {@code ProfileSessions}' job; this
 * class only ever sees the hash.
 */
@Repository
public class ProfileSessionRepository {

    private final JdbcClient jdbcClient;

    public ProfileSessionRepository(JdbcClient jdbcClient) {
        this.jdbcClient = jdbcClient;
    }

    /** A stored session with the profile it signs in. */
    public record StoredSession(Profile profile, Instant createdAt, Instant lastUsedAt) {
    }

    /** Writes nothing when the profile is gone. */
    public void insert(String idHash, String profileId, Instant now) {
        jdbcClient.sql("""
                INSERT INTO profile_session (id_hash, profile_id, created_at, last_used_at)
                SELECT :idHash, id, :now, :now FROM profile WHERE id = :profileId
                """)
                .param("idHash", idHash)
                .param("profileId", profileId)
                .param("now", toEpochMilli(now))
                .update();
    }

    /** Joined to the profile, so a session whose profile is gone (deleted by any jar version) finds nothing. */
    public Optional<StoredSession> find(String idHash) {
        return jdbcClient.sql("""
                SELECT s.created_at AS session_created_at, s.last_used_at,
                       p.id, p.provider, p.subject_hash, p.created_at, p.last_seen_at
                FROM profile_session s JOIN profile p ON p.id = s.profile_id
                WHERE s.id_hash = :idHash
                """)
                .param("idHash", idHash)
                .query((rs, rowNum) -> new StoredSession(
                        ProfileRepository.mapRow(rs, rowNum),
                        fromEpochMilli(rs.getLong("session_created_at")),
                        fromEpochMilli(rs.getLong("last_used_at"))))
                .optional();
    }

    /** An update only: a session ended meanwhile is not brought back. */
    public void touch(String idHash, Instant now) {
        jdbcClient.sql("UPDATE profile_session SET last_used_at = :now WHERE id_hash = :idHash")
                .param("now", toEpochMilli(now))
                .param("idHash", idHash)
                .update();
    }

    public void delete(String idHash) {
        jdbcClient.sql("DELETE FROM profile_session WHERE id_hash = :idHash")
                .param("idHash", idHash)
                .update();
    }

    public int deleteAllForProfile(String profileId) {
        return jdbcClient.sql("DELETE FROM profile_session WHERE profile_id = :profileId")
                .param("profileId", profileId)
                .update();
    }

    /**
     * Keeps {@code keep} of the profile's sessions: {@code current} whatever its time (the
     * clock may have stepped back since the others were used), then the most recently used.
     */
    public void deleteAllBut(String current, String profileId, int keep) {
        jdbcClient.sql("""
                DELETE FROM profile_session
                WHERE profile_id = :profileId AND id_hash NOT IN (
                    SELECT id_hash FROM profile_session
                    WHERE profile_id = :profileId
                    ORDER BY id_hash = :current DESC, last_used_at DESC, rowid DESC
                    LIMIT :keep)
                """)
                .param("profileId", profileId)
                .param("current", current)
                .param("keep", keep)
                .update();
    }

    /** Deletes sessions created, or last used, at or before the given instants. */
    public int deleteExpired(Instant createdUpTo, Instant lastUsedUpTo) {
        return jdbcClient.sql("""
                DELETE FROM profile_session
                WHERE created_at <= :createdUpTo OR last_used_at <= :lastUsedUpTo
                """)
                .param("createdUpTo", toEpochMilli(createdUpTo))
                .param("lastUsedUpTo", toEpochMilli(lastUsedUpTo))
                .update();
    }
}
