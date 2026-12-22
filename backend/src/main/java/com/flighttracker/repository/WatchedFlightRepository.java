package com.flighttracker.repository;

import com.flighttracker.model.WatchedFlight;
import com.flighttracker.profile.ProfileLimitException;
import com.flighttracker.profile.ProfileLimits;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.stereotype.Repository;

import java.sql.ResultSet;
import java.sql.SQLException;
import java.time.Clock;
import java.time.LocalDate;
import java.util.List;
import java.util.Optional;

import static com.flighttracker.repository.Timestamps.fromEpochMilli;

/**
 * The watched_flight table (schema.sql, design §2), mirroring the frontend's
 * watchKey(w). `flight_date` is the board's Swedish local date as yyyy-MM-dd,
 * which sorts lexicographically exactly as it sorts chronologically — that is
 * what {@link #deleteBefore} relies on.
 */
@Repository
public class WatchedFlightRepository {

    private final JdbcClient jdbcClient;
    private final Clock clock;

    public WatchedFlightRepository(JdbcClient jdbcClient, Clock clock) {
        this.jdbcClient = jdbcClient;
        this.clock = clock;
    }

    /**
     * The primary key of one watched flight (profile_id, flight_number,
     * flight_date, airport), which {@link #find}, {@link #upsert} and
     * {@link #delete} take; {@code bind} sets it on a statement's named parameters.
     */
    public record Key(String profileId, String flightNumber, String flightDate, String airport) {
        JdbcClient.StatementSpec bind(JdbcClient.StatementSpec statement) {
            return statement
                    .param("profileId", profileId)
                    .param("flightNumber", flightNumber)
                    .param("flightDate", flightDate)
                    .param("airport", airport);
        }
    }

    private static WatchedFlight mapRow(ResultSet rs, int rowNum) throws SQLException {
        return new WatchedFlight(
                rs.getString("profile_id"),
                rs.getString("flight_number"),
                rs.getString("flight_date"),
                rs.getString("airport"),
                rs.getString("label"),
                fromEpochMilli(rs.getLong("updated_at")));
    }

    public List<WatchedFlight> findByProfileId(String profileId) {
        return jdbcClient.sql("""
                SELECT * FROM watched_flight WHERE profile_id = :profileId
                ORDER BY flight_date, flight_number, airport
                """)
                .param("profileId", profileId)
                .query(WatchedFlightRepository::mapRow)
                .list();
    }

    public Optional<WatchedFlight> find(Key key) {
        return key.bind(jdbcClient.sql("""
                SELECT * FROM watched_flight
                WHERE profile_id = :profileId AND flight_number = :flightNumber
                  AND flight_date = :flightDate AND airport = :airport
                """))
                .query(WatchedFlightRepository::mapRow)
                .optional();
    }

    /**
     * Adds or replaces one watched flight, stamping updated_at. Rejects
     * over-cap or malformed input (including a flight_date that is not a real
     * yyyy-MM-dd date) with {@link ProfileLimitException} before writing. The
     * per-profile row cap is checked inside the same INSERT statement, so it
     * is atomic: a new key past the cap writes nothing, while replacing an
     * existing key at the cap still works. So is the profile's existence: a write
     * that an account delete overtook leaves no row ({@link ProfileGoneException}).
     */
    public void upsert(Key key, String label) {
        ProfileLimits.checkWatchedFlight(key.flightNumber(), key.flightDate(), key.airport(), label);
        int written = key.bind(jdbcClient.sql("""
                INSERT INTO watched_flight
                    (profile_id, flight_number, flight_date, airport, label, updated_at)
                SELECT :profileId, :flightNumber, :flightDate, :airport, :label, :now
                WHERE EXISTS (SELECT 1 FROM profile WHERE id = :profileId)
                  AND ((SELECT COUNT(*) FROM watched_flight WHERE profile_id = :profileId) < :max
                   OR EXISTS (SELECT 1 FROM watched_flight
                              WHERE profile_id = :profileId AND flight_number = :flightNumber
                                AND flight_date = :flightDate AND airport = :airport))
                ON CONFLICT (profile_id, flight_number, flight_date, airport) DO UPDATE SET
                    label = excluded.label,
                    updated_at = excluded.updated_at
                """))
                .param("label", label)
                .param("now", clock.millis())
                .param("max", ProfileLimits.MAX_WATCHED_FLIGHTS_PER_PROFILE)
                .update();
        if (written == 0) {
            ProfileRepository.requireExists(jdbcClient, key.profileId());
            throw new ProfileLimitException(ProfileLimitException.Reason.TOO_MANY_ROWS, "watchedFlights",
                    "a profile may hold at most " + ProfileLimits.MAX_WATCHED_FLIGHTS_PER_PROFILE
                            + " watched flights");
        }
    }

    /**
     * Adds one watched flight only when the profile does not hold its key yet;
     * an existing row is left untouched (the merge's "server row wins", step
     * 5b-3). A write from the start, like {@code FavoriteRepository.insertIfAbsent},
     * so a transaction never upgrades a read snapshot. A new key past the cap
     * writes nothing and throws {@link ProfileLimitException}.
     */
    public void insertIfAbsent(Key key, String label) {
        ProfileLimits.checkWatchedFlight(key.flightNumber(), key.flightDate(), key.airport(), label);
        int written = key.bind(jdbcClient.sql("""
                INSERT INTO watched_flight
                    (profile_id, flight_number, flight_date, airport, label, updated_at)
                SELECT :profileId, :flightNumber, :flightDate, :airport, :label, :now
                WHERE EXISTS (SELECT 1 FROM profile WHERE id = :profileId)
                  AND (SELECT COUNT(*) FROM watched_flight WHERE profile_id = :profileId) < :max
                ON CONFLICT (profile_id, flight_number, flight_date, airport) DO NOTHING
                """))
                .param("label", label)
                .param("now", clock.millis())
                .param("max", ProfileLimits.MAX_WATCHED_FLIGHTS_PER_PROFILE)
                .update();
        if (written == 0 && find(key).isEmpty()) {
            ProfileRepository.requireExists(jdbcClient, key.profileId());
            throw new ProfileLimitException(ProfileLimitException.Reason.TOO_MANY_ROWS, "watchedFlights",
                    "a profile may hold at most " + ProfileLimits.MAX_WATCHED_FLIGHTS_PER_PROFILE
                            + " watched flights");
        }
    }

    public int delete(Key key) {
        return key.bind(jdbcClient.sql("""
                DELETE FROM watched_flight
                WHERE profile_id = :profileId AND flight_number = :flightNumber
                  AND flight_date = :flightDate AND airport = :airport
                """))
                .update();
    }

    public int deleteAllForProfile(String profileId) {
        return jdbcClient.sql("DELETE FROM watched_flight WHERE profile_id = :profileId")
                .param("profileId", profileId)
                .update();
    }

    /**
     * Prunes rows whose board date is strictly before {@code cutoff} — the
     * flight is long gone, so the row is useless (design §2). Deletes by
     * {@code flight_date < cutoff} as text: yyyy-MM-dd compares lexicographically
     * the same as chronologically, and this small table needs no index for it.
     */
    public int deleteBefore(LocalDate cutoff) {
        return jdbcClient.sql("DELETE FROM watched_flight WHERE flight_date < :cutoff")
                .param("cutoff", cutoff.toString())
                .update();
    }
}
