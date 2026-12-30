package com.flighttracker.service.enrichment;

import org.springframework.beans.factory.annotation.Value;
import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty;
import org.springframework.scheduling.annotation.Scheduled;
import org.springframework.stereotype.Component;

import java.io.IOException;
import java.io.InputStream;
import java.time.Clock;
import java.time.Duration;

/**
 * Keeps the Mictronics aircraft database (ODC-By 1.0,
 * github.com/Mictronics/aircraft-database) up to date and gives it to
 * {@link AircraftDirectory}. The file changes weekly; it is asked about every
 * three days, and only a changed one is sent (about 4 MB).
 *
 * <p>Switched off, neither the source nor the saved copy is read, and types
 * and registrations come from adsbdb alone.
 */
@Component
@ConditionalOnProperty(name = "flighttracker.aircraft-file.enabled", havingValue = "true", matchIfMissing = true)
public class AircraftFileUpdater extends DataFileUpdater<AircraftBook> {

    static final String FILE_NAME = "mictronics-aircraft.zip";
    static final Duration CHECK_EVERY = Duration.ofDays(3);

    private final AircraftDirectory directory;

    public AircraftFileUpdater(AircraftDirectory directory, Clock clock,
                               @Value("${flighttracker.db-path:./data/flighttracker.db}") String dbPath,
                               @Value("${flighttracker.aircraft-file.url}") String url,
                               @Value("${flighttracker.aircraft-file.min-aircraft:300000}") int minAircraft) {
        super("aircraft", clock, dbPath, FILE_NAME, url, CHECK_EVERY, true, minAircraft);
        this.directory = directory;
    }

    @Scheduled(fixedDelayString = "${flighttracker.aircraft-file.tick-ms:60000}")
    void tick() {
        runIfDue();
    }

    @Override
    AircraftBook read(InputStream packed) throws IOException {
        return AircraftBook.read(packed);
    }

    @Override
    int size(AircraftBook book) {
        return book.size();
    }

    @Override
    int skipped(AircraftBook book) {
        return book.skipped();
    }

    @Override
    int currentSize() {
        return directory.size();
    }

    @Override
    void use(AircraftBook book) {
        directory.use(book);
    }
}
