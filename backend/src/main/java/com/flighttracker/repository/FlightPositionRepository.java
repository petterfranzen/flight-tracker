package com.flighttracker.repository;

import com.flighttracker.model.FlightPosition;
import org.springframework.jdbc.core.RowCallbackHandler;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.stereotype.Repository;

import java.sql.ResultSet;
import java.sql.SQLException;
import java.time.Clock;
import java.time.Instant;
import java.util.List;
import java.util.Optional;
import java.util.function.Consumer;

import static com.flighttracker.repository.Timestamps.fromEpochMilli;
import static com.flighttracker.repository.Timestamps.toEpochMilli;

/**
 * flight_position only — the append-only history table. Everything that
 * used to live here reading/writing aircraft_latest_position (the "latest
 * per aircraft" summary table) moved to LiveStateStore (service/live/) as
 * part of cloud migration A1 — see that class's own javadoc. This
 * repository still backs the things only flight_position's real history
 * can answer: dedup-on-insert, leg/altitude lookups for the dossier, and
 * the usage report's raw window reads.
 *
 * Cloud migration A2: JdbcClient + record, replacing the Spring Data JPA
 * repository this used to be. The one exception is PositionPersistenceService.
 * persistBatch's ~13k-row global-sweep insert, which stays on raw
 * JdbcTemplate.batchUpdate — JdbcClient's fluent single-statement API has
 * no batching primitive, and that path was never routed through this
 * repository interface even before A2 (see PositionPersistenceService's
 * own class javadoc).
 */
@Repository
public class FlightPositionRepository {

    private final JdbcClient jdbcClient;
    private final Clock clock;

    public FlightPositionRepository(JdbcClient jdbcClient, Clock clock) {
        this.jdbcClient = jdbcClient;
        this.clock = clock;
    }

    private static FlightPosition mapRow(ResultSet rs, int rowNum) throws SQLException {
        return new FlightPosition(
                rs.getLong("id"),
                rs.getString("icao24"),
                rs.getString("callsign"),
                fromEpochMilli(rs.getLong("observed_at")),
                rs.getDouble("latitude"),
                rs.getDouble("longitude"),
                (Double) rs.getObject("altitude_m"),
                (Double) rs.getObject("velocity_ms"),
                (Double) rs.getObject("heading_deg"),
                (Double) rs.getObject("vertical_rate_ms"),
                rs.getInt("on_ground") != 0,
                rs.getString("agent_source"));
    }

    // Two agents (or two poll cycles of the same agent, when OpenSky hasn't
    // refreshed an aircraft between our polls) can report the exact same
    // (icao24, observed_at, agent_source) tick. ON CONFLICT DO NOTHING
    // sidesteps that entirely — the duplicate is a no-op at the SQL level,
    // not an error. RETURNING * (supported natively since SQLite 3.35) is
    // what lets the caller tell "inserted" apart from "duplicate, skipped"
    // without a second round trip.
    //
    // `position` is a report not yet stored: its id is ignored (the row gets
    // its own), and inserted_at is stamped from the clock.
    public Optional<FlightPosition> insertIgnoringDuplicate(FlightPosition position) {
        return jdbcClient.sql("""
                INSERT INTO flight_position
                    (icao24, callsign, observed_at, latitude, longitude, altitude_m,
                     velocity_ms, heading_deg, vertical_rate_ms, on_ground, agent_source, inserted_at)
                VALUES
                    (:icao24, :callsign, :observedAt, :latitude, :longitude, :altitudeM,
                     :velocityMs, :headingDeg, :verticalRateMs, :onGround, :agentSource, :insertedAt)
                ON CONFLICT (icao24, observed_at, agent_source) DO NOTHING
                RETURNING *
                """)
                .param("icao24", position.icao24())
                .param("callsign", position.callsign())
                .param("observedAt", toEpochMilli(position.observedAt()))
                .param("latitude", position.latitude())
                .param("longitude", position.longitude())
                .param("altitudeM", position.altitudeM())
                .param("velocityMs", position.velocityMs())
                .param("headingDeg", position.headingDeg())
                .param("verticalRateMs", position.verticalRateMs())
                .param("onGround", position.onGround() ? 1 : 0)
                .param("agentSource", position.agentSource())
                .param("insertedAt", clock.millis())
                .query(FlightPositionRepository::mapRow)
                .optional();
    }

    // "Current flight time" for the dossier (AircraftController) — this
    // leg's takeoff time, not the first time we ever saw the aircraft.
    // "This leg" means the most recent one, whether still airborne or
    // already landed again: the first airborne report after the most recent
    // leg boundary (defined below).
    //
    // A row starts a new leg when it's airborne and any of these hold
    // against the row immediately before it (LAG() over this aircraft's
    // own chronological history):
    //  - there is no previous row, or it was on the ground. IS NOT is
    //    SQLite's null-safe comparison (NULL IS NOT 0 is true).
    //  - the callsign changed. Airlines fly a new flight number on every
    //    leg, and it's the one signal that survives a turnaround we never
    //    saw on the ground: OpenSky's ground coverage is patchy and the
    //    global sweep is minutes apart, so a quick stop (ARN->AMS->onward)
    //    often leaves no on_ground row at all, and the legs used to merge.
    //  - a silence of LEG_GAP_MINUTES or more that began at low altitude:
    //    went quiet on approach, reappeared later. A gap at cruise altitude
    //    (an ocean crossing out of receiver range) never splits a leg.
    public static final long LEG_GAP_MINUTES = 20;
    public static final double LEG_GAP_MAX_ALTITUDE_M = 3000;

    public Optional<Instant> findCurrentLegTakeoffTime(String icao24) {
        return jdbcClient.sql("""
                SELECT observed_at
                FROM (
                    SELECT observed_at, on_ground, callsign,
                           LAG(on_ground)   OVER w AS prev_on_ground,
                           LAG(callsign)    OVER w AS prev_callsign,
                           LAG(observed_at) OVER w AS prev_observed_at,
                           LAG(altitude_m)  OVER w AS prev_altitude_m
                    FROM flight_position
                    WHERE icao24 = :icao24
                    WINDOW w AS (ORDER BY observed_at)
                ) transitions
                WHERE on_ground = 0
                  AND (prev_on_ground IS NOT 0
                       OR (NULLIF(TRIM(callsign), '') IS NOT NULL
                           AND NULLIF(TRIM(prev_callsign), '') IS NOT NULL
                           AND UPPER(TRIM(callsign)) <> UPPER(TRIM(prev_callsign)))
                       OR (observed_at - prev_observed_at >= :gapMillis
                           AND COALESCE(prev_altitude_m, 0) < :gapMaxAltitude))
                ORDER BY observed_at DESC
                LIMIT 1
                """)
                .param("icao24", icao24)
                .param("gapMillis", LEG_GAP_MINUTES * 60_000)
                .param("gapMaxAltitude", LEG_GAP_MAX_ALTITUDE_M)
                .query(Long.class)
                .optional()
                .map(Timestamps::fromEpochMilli);
    }

    // "Cruising altitude" for the dossier: the highest altitude reached so
    // far in the current leg (from legStart, i.e. findCurrentLegTakeoffTime
    // above). Still meaningful after landing (it's simply that completed
    // flight's peak), but only airborne, above-zero reports count: an
    // on-ground or barometric below-zero reading is never a cruising altitude.
    public Optional<Double> findMaxAltitudeSince(String icao24, Instant legStart) {
        return jdbcClient.sql("""
                SELECT MAX(altitude_m) FROM flight_position
                WHERE icao24 = :icao24 AND observed_at >= :legStart AND on_ground = 0 AND altitude_m > 0
                """)
                .param("icao24", icao24)
                .param("legStart", toEpochMilli(legStart))
                .query(Double.class)
                .optional();
    }

    // The other input LandingAssessment's altitude trend needs: altitude at an earlier
    // reference point, to turn into a real trend rather than reading the
    // single latest (possibly noisy) vertical_rate_ms in isolation.
    // Bounded to >= legStart so a short-on-data early flight falls back to
    // "no earlier point yet" (empty) rather than reaching into a previous,
    // unrelated leg.
    public Optional<Double> findAltitudeAtOrBefore(String icao24, Instant legStart, Instant atOrBefore) {
        return jdbcClient.sql("""
                SELECT altitude_m
                FROM flight_position
                WHERE icao24 = :icao24 AND observed_at >= :legStart AND observed_at <= :atOrBefore
                ORDER BY observed_at DESC
                LIMIT 1
                """)
                .param("icao24", icao24)
                .param("legStart", toEpochMilli(legStart))
                .param("atOrBefore", toEpochMilli(atOrBefore))
                .query(Double.class)
                .optional();
    }

    /** The first airborne altitude reported from {@code from} up to, not including, {@code before}. */
    public Optional<Double> findEarliestAltitudeBetween(String icao24, Instant from, Instant before) {
        return jdbcClient.sql("""
                SELECT altitude_m
                FROM flight_position
                WHERE icao24 = :icao24 AND observed_at >= :from AND observed_at < :before
                  AND on_ground = 0 AND altitude_m IS NOT NULL
                ORDER BY observed_at ASC
                LIMIT 1
                """)
                .param("icao24", icao24)
                .param("from", toEpochMilli(from))
                .param("before", toEpochMilli(before))
                .query(Double.class)
                .optional();
    }

    // Usage calc: full ordered history for one aircraft in a window.
    public List<FlightPosition> findByIcao24AndObservedAtBetween(String icao24, Instant from, Instant to) {
        return listInWindow(jdbcClient.sql("""
                SELECT * FROM flight_position
                WHERE icao24 = :icao24 AND observed_at BETWEEN :from AND :to
                ORDER BY observed_at ASC
                """)
                .param("icao24", icao24), from, to);
    }

    // Usage calc: every row in a window, for the fleet report, handed to
    // the consumer one at a time in (icao24, observed_at) order. Streamed
    // rather than collected so a window's memory cost is one row, not the
    // whole window; the caller accumulates per aircraft as rows arrive.
    public void forEachInWindowByAircraft(Instant from, Instant to, Consumer<FlightPosition> consumer) {
        jdbcClient.sql("""
                SELECT * FROM flight_position
                WHERE observed_at BETWEEN :from AND :to
                ORDER BY icao24 ASC, observed_at ASC
                """)
                .param("from", toEpochMilli(from))
                .param("to", toEpochMilli(to))
                .query((RowCallbackHandler) rs -> consumer.accept(mapRow(rs, 0)));
    }

    /** Binds the :from/:to window to a SELECT * and reads every row it returns. */
    private static List<FlightPosition> listInWindow(JdbcClient.StatementSpec select, Instant from, Instant to) {
        return select
                .param("from", toEpochMilli(from))
                .param("to", toEpochMilli(to))
                .query(FlightPositionRepository::mapRow)
                .list();
    }
}
