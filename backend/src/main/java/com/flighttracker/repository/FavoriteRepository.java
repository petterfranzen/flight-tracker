package com.flighttracker.repository;

import com.flighttracker.model.Favorite;
import com.flighttracker.profile.ProfileLimitException;
import com.flighttracker.profile.ProfileLimits;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.stereotype.Repository;

import java.sql.ResultSet;
import java.sql.SQLException;
import java.time.Clock;
import java.util.List;
import java.util.Optional;

import static com.flighttracker.repository.Timestamps.fromEpochMilli;

/**
 * The favorite table (schema.sql, design §2), keyed (profile_id, kind, item_key)
 * the way the frontend already keys a favourite. `data` is the frontend's own
 * JSON, stored verbatim.
 */
@Repository
public class FavoriteRepository {

    private final JdbcClient jdbcClient;
    private final Clock clock;

    public FavoriteRepository(JdbcClient jdbcClient, Clock clock) {
        this.jdbcClient = jdbcClient;
        this.clock = clock;
    }

    private static Favorite mapRow(ResultSet rs, int rowNum) throws SQLException {
        return new Favorite(
                rs.getString("profile_id"),
                rs.getString("kind"),
                rs.getString("item_key"),
                rs.getString("data"),
                fromEpochMilli(rs.getLong("updated_at")));
    }

    public List<Favorite> findByProfileId(String profileId) {
        return jdbcClient.sql("SELECT * FROM favorite WHERE profile_id = :profileId ORDER BY kind, item_key")
                .param("profileId", profileId)
                .query(FavoriteRepository::mapRow)
                .list();
    }

    /** The WHERE clause that picks out one favourite by its full key. */
    private static final String ONE_FAVORITE = " FROM favorite WHERE profile_id = :profileId AND kind = :kind AND item_key = :itemKey";

    /** One favourite's full key, as the table keys it. */
    public record Key(String profileId, String kind, String itemKey) {
        JdbcClient.StatementSpec bind(JdbcClient.StatementSpec statement) {
            return statement
                    .param("profileId", profileId)
                    .param("kind", kind)
                    .param("itemKey", itemKey);
        }
    }

    private JdbcClient.StatementSpec forKey(String verb, Key key) {
        return key.bind(jdbcClient.sql(verb + ONE_FAVORITE));
    }

    public Optional<Favorite> find(Key key) {
        return forKey("SELECT *", key)
                .query(FavoriteRepository::mapRow)
                .optional();
    }

    /**
     * Adds or replaces one favourite, stamping updated_at. Rejects over-cap or
     * malformed input with {@link ProfileLimitException} before writing. The
     * per-profile row cap is checked inside the same INSERT statement, so it
     * is atomic: a new key past the cap writes nothing, while replacing an
     * existing key at the cap still works. So is the profile's existence: a write
     * that an account delete overtook leaves no row ({@link ProfileGoneException}).
     */
    public void upsert(Key key, String data) {
        ProfileLimits.checkFavorite(key.kind(), key.itemKey(), data);
        int written = key.bind(jdbcClient.sql("""
                INSERT INTO favorite (profile_id, kind, item_key, data, updated_at)
                SELECT :profileId, :kind, :itemKey, :data, :now
                WHERE EXISTS (SELECT 1 FROM profile WHERE id = :profileId)
                  AND ((SELECT COUNT(*) FROM favorite WHERE profile_id = :profileId) < :max
                   OR EXISTS (SELECT 1 FROM favorite
                              WHERE profile_id = :profileId AND kind = :kind AND item_key = :itemKey))
                ON CONFLICT (profile_id, kind, item_key) DO UPDATE SET
                    data = excluded.data,
                    updated_at = excluded.updated_at
                """))
                .param("data", data)
                .param("now", clock.millis())
                .param("max", ProfileLimits.MAX_FAVORITES_PER_PROFILE)
                .update();
        if (written == 0) {
            ProfileRepository.requireExists(jdbcClient, key.profileId());
            throw new ProfileLimitException(ProfileLimitException.Reason.TOO_MANY_ROWS, "favorites",
                    "a profile may hold at most " + ProfileLimits.MAX_FAVORITES_PER_PROFILE + " favorites");
        }
    }

    /**
     * Adds one favourite only when the profile does not hold its key yet; an
     * existing row is left untouched (the merge's "server row wins", step 5b-3).
     * The statement is a write from the start, so inside a transaction it takes
     * SQLite's write lock first instead of upgrading a read snapshot (which fails
     * with SQLITE_BUSY_SNAPSHOT once another connection has committed). A new key
     * past the cap writes nothing and throws {@link ProfileLimitException}.
     */
    public void insertIfAbsent(Key key, String data) {
        ProfileLimits.checkFavorite(key.kind(), key.itemKey(), data);
        int written = key.bind(jdbcClient.sql("""
                INSERT INTO favorite (profile_id, kind, item_key, data, updated_at)
                SELECT :profileId, :kind, :itemKey, :data, :now
                WHERE EXISTS (SELECT 1 FROM profile WHERE id = :profileId)
                  AND (SELECT COUNT(*) FROM favorite WHERE profile_id = :profileId) < :max
                ON CONFLICT (profile_id, kind, item_key) DO NOTHING
                """))
                .param("data", data)
                .param("now", clock.millis())
                .param("max", ProfileLimits.MAX_FAVORITES_PER_PROFILE)
                .update();
        if (written == 0 && find(key).isEmpty()) {
            ProfileRepository.requireExists(jdbcClient, key.profileId());
            throw new ProfileLimitException(ProfileLimitException.Reason.TOO_MANY_ROWS, "favorites",
                    "a profile may hold at most " + ProfileLimits.MAX_FAVORITES_PER_PROFILE + " favorites");
        }
    }

    public int delete(Key key) {
        return forKey("DELETE", key).update();
    }

    public int deleteAllForProfile(String profileId) {
        return jdbcClient.sql("DELETE FROM favorite WHERE profile_id = :profileId")
                .param("profileId", profileId)
                .update();
    }

    public long countForProfile(String profileId) {
        return jdbcClient.sql("SELECT COUNT(*) FROM favorite WHERE profile_id = :profileId")
                .param("profileId", profileId)
                .query(Long.class)
                .single();
    }
}
