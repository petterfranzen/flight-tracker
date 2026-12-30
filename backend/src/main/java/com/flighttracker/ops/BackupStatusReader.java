package com.flighttracker.ops;

import com.flighttracker.dto.BackupTimes;
import jakarta.annotation.PostConstruct;
import jakarta.annotation.PreDestroy;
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
import java.time.Instant;
import java.time.format.DateTimeParseException;
import java.util.Optional;
import java.util.concurrent.Executors;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.TimeUnit;
import java.util.regex.Pattern;

/**
 * The two times the server's backup job writes to its status file, for
 * GET /api/health. The job is not part of this app, so nothing about the file
 * may disturb the health check: a thread of its own reads it every
 * {@link #INTERVAL_MINUTES} minutes, and {@link #times()} only returns what it last
 * found. If a read hangs, that thread alone waits (it is not from the
 * {@code @Scheduled} pool) and the last times stay. Only the times of the two
 * known apps are ever passed on, and a file that is missing, unreadable, too
 * large or malformed reads as "no answer". An empty setting turns it off.
 */
@Component
public class BackupStatusReader {

    static final int INTERVAL_MINUTES = 5;
    static final int MAX_BYTES = 4096;

    private static final Logger log = LoggerFactory.getLogger(BackupStatusReader.class);
    /** The job's own format, e.g. 2027-01-02T03:10:00Z. */
    private static final Pattern UTC_SECONDS = Pattern.compile("\\d{4}-\\d\\d-\\d\\dT\\d\\d:\\d\\d:\\d\\dZ");

    private final String file;
    private final ObjectMapper objectMapper;
    // A daemon, so that a hanging read doesn't keep the app from stopping either.
    private final ScheduledExecutorService reader = Executors.newSingleThreadScheduledExecutor(
            Thread.ofPlatform().daemon().name("backup-status").factory());

    private volatile Optional<BackupTimes> last = Optional.empty();

    public BackupStatusReader(@Value("${flighttracker.backup-status-file:/var/lib/offsite-backup/status.json}") String file,
                              ObjectMapper objectMapper) {
        this.file = file;
        this.objectMapper = objectMapper;
    }

    @PostConstruct
    void start() {
        if (!file.isBlank()) reader.scheduleWithFixedDelay(this::refresh, 0, INTERVAL_MINUTES, TimeUnit.MINUTES);
    }

    @PreDestroy
    void stop() {
        reader.shutdownNow();
    }

    /** What the last finished read found. Never touches the disk. */
    public Optional<BackupTimes> times() {
        return last;
    }

    void refresh() {
        try {
            last = read(Path.of(file));
        } catch (Throwable t) { // anything that got out would end the schedule
            last = Optional.empty();
            // The type only: a parser's message can quote the file.
            log.warn("The backup status file can't be used ({}); /api/health leaves it out", t.getClass().getSimpleName());
        }
    }

    private Optional<BackupTimes> read(Path path) throws IOException {
        if (!Files.isRegularFile(path)) return Optional.empty(); // not there yet, or a pipe or device
        JsonNode json = objectMapper.readTree(content(path));
        BackupTimes times = new BackupTimes(time(json, BackupTimes.FLIGHT_TRACKER), time(json, BackupTimes.DINNER_PLANNER));
        return times.flightTracker() == null && times.dinnerPlanner() == null ? Optional.empty() : Optional.of(times);
    }

    /** Not private: a test makes it hang. */
    byte[] content(Path path) throws IOException {
        try (InputStream in = Files.newInputStream(path)) {
            byte[] bytes = in.readNBytes(MAX_BYTES + 1);
            if (bytes.length > MAX_BYTES) throw new IOException("too large");
            return bytes;
        }
    }

    /** Null when the app has no entry, or one that is not a UTC time to the second. */
    private static Instant time(JsonNode json, String app) {
        JsonNode value = json.get(app);
        if (value == null || !value.isString() || !UTC_SECONDS.matcher(value.stringValue()).matches()) return null;
        try {
            return Instant.parse(value.stringValue());
        } catch (DateTimeParseException e) {
            return null;
        }
    }
}
