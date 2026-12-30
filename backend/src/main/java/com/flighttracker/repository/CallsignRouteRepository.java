package com.flighttracker.repository;

import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.stereotype.Repository;

import java.util.function.IntSupplier;

/**
 * The routes saved in the database before routes came from a file (see
 * CallsignRouteService). Nothing reads or writes them any more; all that is
 * left is removing them, for SavedAdsbdbRouteCleanup.
 *
 * <p>In batches, each its own transaction, so the pollers' writes get their
 * turn in between.
 */
@Repository
public class CallsignRouteRepository {

    static final int BATCH = 2_000;

    private final JdbcClient jdbcClient;

    public CallsignRouteRepository(JdbcClient jdbcClient) {
        this.jdbcClient = jdbcClient;
    }

    /** Empties callsign_route; returns how many rows went. */
    public int deleteAll() {
        return inBatches(() -> jdbcClient.sql("""
                DELETE FROM callsign_route WHERE rowid IN (SELECT rowid FROM callsign_route LIMIT :batch)
                """).param("batch", BATCH).update());
    }

    /** Blanks the aircraft table's legacy route columns; returns how many aircraft had one. */
    public int clearAircraftRoutes() {
        return inBatches(() -> jdbcClient.sql("""
                UPDATE aircraft SET
                    origin_airport = NULL, origin_airport_name = NULL,
                    origin_airport_lat = NULL, origin_airport_lon = NULL,
                    destination_airport = NULL, destination_airport_name = NULL,
                    destination_airport_lat = NULL, destination_airport_lon = NULL
                WHERE rowid IN (SELECT rowid FROM aircraft
                    WHERE coalesce(origin_airport, origin_airport_name, origin_airport_lat, origin_airport_lon,
                        destination_airport, destination_airport_name, destination_airport_lat, destination_airport_lon)
                        IS NOT NULL
                    LIMIT :batch)
                """).param("batch", BATCH).update());
    }

    /** Blanks the two route airports noted with each landing training row; returns how many had one. */
    public int clearTrainingRoutes() {
        return inBatches(() -> jdbcClient.sql("""
                UPDATE track_end_feature SET origin_icao = NULL, destination_icao = NULL
                WHERE rowid IN (SELECT rowid FROM track_end_feature
                    WHERE coalesce(origin_icao, destination_icao) IS NOT NULL
                    LIMIT :batch)
                """).param("batch", BATCH).update());
    }

    private static int inBatches(IntSupplier batch) {
        int total = 0;
        for (int n = batch.getAsInt(); n > 0; n = batch.getAsInt()) total += n;
        return total;
    }
}
