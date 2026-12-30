package com.flighttracker.ops;

import com.flighttracker.dto.BackupTimes;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.stereotype.Component;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.ObjectMapper;

import java.io.IOException;
import java.io.InputStream;
import java.nio.file.Files;
import java.nio.file.Path;
import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.time.format.DateTimeParseException;
import java.util.Optional;

/**
 * The two times the server's backup job writes to its status file, for
 * GET /api/health. The job is not part of this app, so nothing about the file
 * may disturb the health check: it is read at most once per {@link #KEEP},
 * only the times of the two known apps are ever passed on, and a file that is missing,
 * unreadable, too large or malformed reads as "no answer".
 */
@Component
public class BackupStatusReader {

    static final Duration KEEP = Duration.ofMinutes(5);
    static final int MAX_BYTES = 4096;

    private static final Logger log = LoggerFactory.getLogger(BackupStatusReader.class);

    private final Path file;
    private final ObjectMapper objectMapper;
    private final Clock clock;

    private Instant readAt;
    private Optional<BackupTimes> kept = Optional.empty();

    public BackupStatusReader(@Value("${flighttracker.backup-status-file:/var/lib/offsite-backup/status.json}") Path file,
                              ObjectMapper objectMapper,
                              Clock clock) {
        this.file = file;
        this.objectMapper = objectMapper;
        this.clock = clock;
    }

    public synchronized Optional<BackupTimes> times() {
        Instant now = clock.instant();
        if (readAt == null || !now.isBefore(readAt.plus(KEEP))) {
            readAt = now;
            kept = read();
        }
        return kept;
    }

    private Optional<BackupTimes> read() {
        // Also false for a pipe or device, which could block the health check.
        if (!Files.isRegularFile(file)) return Optional.empty();
        try {
            JsonNode json = objectMapper.readTree(content());
            BackupTimes times = new BackupTimes(time(json, BackupTimes.FLIGHT_TRACKER), time(json, BackupTimes.DINNER_PLANNER));
            return times.flightTracker() == null && times.dinnerPlanner() == null ? Optional.empty() : Optional.of(times);
        } catch (IOException | RuntimeException e) {
            // The type only: a parser's message can quote the file.
            log.warn("The backup status file can't be used ({}); /api/health leaves it out", e.getClass().getSimpleName());
            return Optional.empty();
        }
    }

    private byte[] content() throws IOException {
        try (InputStream in = Files.newInputStream(file)) {
            byte[] bytes = in.readNBytes(MAX_BYTES + 1);
            if (bytes.length > MAX_BYTES) throw new IOException("too large");
            return bytes;
        }
    }

    /** Null when the app has no entry, or one that is not an ISO 8601 UTC time. */
    private static Instant time(JsonNode json, String app) {
        JsonNode value = json.get(app);
        if (value == null || !value.isString()) return null;
        try {
            return Instant.parse(value.stringValue());
        } catch (DateTimeParseException e) {
            return null;
        }
    }
}
