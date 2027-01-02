package com.flighttracker.service.enrichment;

import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.scheduling.annotation.Scheduled;
import org.springframework.stereotype.Component;

import java.io.ByteArrayInputStream;
import java.io.EOFException;
import java.io.IOException;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URI;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.StandardCopyOption;
import java.nio.file.attribute.FileTime;
import java.time.Clock;
import java.time.Duration;
import java.time.Instant;

/**
 * Keeps a copy of the VRS standing-data routes file (CC0 1.0,
 * github.com/vradarserver/standing-data, through the mirror
 * github.com/adsblol/vrs-standing-data) next to the database and gives it to
 * {@link CallsignRouteService}.
 *
 * <p>One request a day, and only a changed file is sent (about 5 MB). A new
 * file replaces the old one only after it has been read whole and looks
 * right; whatever goes wrong before that, the routes already in use stay. A
 * restart reads the saved copy, so it needs no network. If the app stopped
 * while it was reading a new file, the next start waits before it asks again.
 */
@Component
public class RouteFileUpdater {

    private static final Logger log = LoggerFactory.getLogger(RouteFileUpdater.class);

    static final String FILE_NAME = "vrs-routes.csv.gz";
    static final Duration CHECK_EVERY = Duration.ofHours(24);
    static final Duration RETRY_AFTER_FAILURE = Duration.ofHours(1);
    /** With no routes at all the first retry comes this soon, and each one after waits twice as long, up to the hour. */
    static final Duration FIRST_RETRY_WITHOUT_ROUTES = Duration.ofMinutes(2);
    /** The packed file is about 4.6 MB. */
    static final int MAX_DOWNLOAD_BYTES = 20_000_000;
    /** A new file with fewer than this share of the current routes is taken for a broken one. */
    static final double MIN_SHARE_OF_CURRENT = 0.8;
    /** More unreadable lines than this and the format has changed. */
    static final double MAX_SKIPPED_SHARE = 0.01;

    /** A file that arrived but can't be used: asking again soon would only fetch the same one. */
    private static final class UnusableFileException extends IOException {
        UnusableFileException(String message) {
            super(message);
        }
    }

    private final CallsignRouteService routeService;
    private final Clock clock;
    private final Path file;
    /** There while a new file is being read, so a start can tell that the last one didn't get through it. */
    private final Path reading;
    private final URI url;
    private final boolean downloadEnabled;
    private final int minRoutes;

    private boolean savedCopyTried;
    private Instant nextCheck = Instant.EPOCH;
    private Duration retryWithoutRoutes = FIRST_RETRY_WITHOUT_ROUTES;

    public RouteFileUpdater(CallsignRouteService routeService, Clock clock,
                            @Value("${flighttracker.db-path:./data/flighttracker.db}") String dbPath,
                            @Value("${flighttracker.routes.url}") String url,
                            @Value("${flighttracker.routes.download-enabled:true}") boolean downloadEnabled,
                            @Value("${flighttracker.routes.min-routes:300000}") int minRoutes) {
        this.routeService = routeService;
        this.clock = clock;
        this.file = Path.of(dbPath).toAbsolutePath().resolveSibling(FILE_NAME);
        this.reading = file.resolveSibling(FILE_NAME + ".reading");
        this.url = URI.create(url);
        this.downloadEnabled = downloadEnabled;
        this.minRoutes = minRoutes;
    }

    /** Runs every minute but rarely has anything to do; see {@link #nextCheck}. */
    @Scheduled(fixedDelayString = "${flighttracker.routes.tick-ms:60000}")
    void tick() {
        if (!savedCopyTried) {
            savedCopyTried = true;
            readSavedCopy();
            nextCheck = firstCheck();
        }
        Instant now = clock.instant();
        if (!downloadEnabled || now.isBefore(nextCheck)) return;
        nextCheck = now.plus(CHECK_EVERY);  // holds if check() ends in an Error
        nextCheck = now.plus(check());
    }

    /** At once, unless the app stopped in the middle of a new file: that one would be sent again. */
    private Instant firstCheck() {
        try {
            if (!Files.exists(reading)) return Instant.EPOCH;
            Instant now = clock.instant();
            Instant stopped = Files.getLastModifiedTime(reading).toInstant();
            Instant next = (stopped.isBefore(now) ? stopped : now).plus(waitAfterUnusableFile());
            if (next.isAfter(now)) {
                log.warn("The app stopped while reading a new routes file; not asking again before {}", next);
            }
            return next;
        } catch (IOException e) {
            return Instant.EPOCH;
        }
    }

    private Duration waitAfterUnusableFile() {
        return routeService.size() == 0 ? RETRY_AFTER_FAILURE : CHECK_EVERY;
    }

    private void readSavedCopy() {
        if (!Files.exists(file)) return;
        try (InputStream in = Files.newInputStream(file)) {
            use(readChecked(in), "saved copy");
        } catch (IOException | RuntimeException e) {
            log.warn("Saved routes file can't be used, waiting for a new one: {}", e.toString());
        }
    }

    /** Asks for a newer file and takes it into use; says how long to wait before asking again. */
    private Duration check() {
        try {
            HttpURLConnection connection = open();
            try {
                int status = connection.getResponseCode();
                if (status == HttpURLConnection.HTTP_NOT_MODIFIED) return CHECK_EVERY;
                if (status != HttpURLConnection.HTTP_OK) throw new IOException("HTTP " + status);
                byte[] data = download(connection);
                RouteBook book = readNew(data);
                if (book.size() < routeService.size() * MIN_SHARE_OF_CURRENT) {
                    throw new UnusableFileException(book.size() + " routes, where the current file has " + routeService.size());
                }
                // The server's date for this file, so the next request can ask for anything newer.
                long modified = connection.getLastModified();
                save(data, FileTime.fromMillis(modified > 0 ? modified : clock.millis()));
                use(book, "new file");
                return CHECK_EVERY;
            } finally {
                connection.disconnect();
            }
        } catch (UnusableFileException e) {
            log.warn("New routes file rejected, keeping the current {} routes: {}", routeService.size(), e.getMessage());
            return waitAfterUnusableFile();
        } catch (IOException | RuntimeException e) {
            log.warn("Could not update the routes file, keeping the current {} routes: {}", routeService.size(), e.toString());
            return retryAfterFailure();
        }
    }

    private Duration retryAfterFailure() {
        if (routeService.size() > 0) return RETRY_AFTER_FAILURE;
        Duration wait = retryWithoutRoutes;
        Duration twice = wait.multipliedBy(2);
        retryWithoutRoutes = twice.compareTo(RETRY_AFTER_FAILURE) < 0 ? twice : RETRY_AFTER_FAILURE;
        return wait;
    }

    // HttpURLConnection rather than HttpClient: its read timeout also covers a
    // body that stalls halfway, which would otherwise hold a scheduler thread.
    private HttpURLConnection open() throws IOException {
        HttpURLConnection connection = (HttpURLConnection) url.toURL().openConnection();
        connection.setConnectTimeout(10_000);
        connection.setReadTimeout(30_000);
        connection.setInstanceFollowRedirects(false);
        // Only when the saved copy is in use: a broken one must be replaced even if it is the newest.
        if (routeService.size() > 0 && Files.exists(file)) {
            connection.setIfModifiedSince(Files.getLastModifiedTime(file).toMillis());
        }
        return connection;
    }

    private static byte[] download(HttpURLConnection connection) throws IOException {
        try (InputStream body = connection.getInputStream()) {
            byte[] data = body.readNBytes(MAX_DOWNLOAD_BYTES + 1);
            if (data.length > MAX_DOWNLOAD_BYTES) {
                throw new UnusableFileException("larger than " + MAX_DOWNLOAD_BYTES + " bytes");
            }
            // The stream just ends when the connection is lost halfway.
            long announced = connection.getContentLengthLong();
            if (announced >= 0 && data.length < announced) {
                throw new EOFException("download cut off after " + data.length + " of " + announced + " bytes");
            }
            return data;
        }
    }

    /** Written beside the current file and moved over it, so a crash never leaves half a file. */
    private void save(byte[] data, FileTime modified) throws IOException {
        Path part = file.resolveSibling(FILE_NAME + ".part");
        Files.createDirectories(file.getParent());
        Files.write(part, data);
        Files.setLastModifiedTime(part, modified);
        Files.move(part, file, StandardCopyOption.REPLACE_EXISTING, StandardCopyOption.ATOMIC_MOVE);
    }

    private RouteBook readNew(byte[] data) throws IOException {
        Files.createDirectories(file.getParent());
        Files.writeString(reading, "");
        Files.setLastModifiedTime(reading, FileTime.fromMillis(clock.millis()));
        try {
            RouteBook book = readChecked(new ByteArrayInputStream(data));
            Files.delete(reading);
            return book;
        } catch (IOException | RuntimeException e) {    // not an Error: then the mark stays for the next start
            Files.deleteIfExists(reading);
            throw e;
        }
    }

    /** Not private: a test replaces it. */
    RouteBook read(InputStream in) throws IOException {
        return RouteBook.read(in);
    }

    private RouteBook readChecked(InputStream in) throws IOException {
        RouteBook book;
        try {
            book = read(in);
        } catch (EOFException e) {
            throw e;    // cut short on the way, so worth fetching again
        } catch (IOException e) {
            throw new UnusableFileException(e.toString());
        }
        if (book.size() < minRoutes) {
            throw new UnusableFileException("only " + book.size() + " routes");
        }
        if (book.skipped() > (book.size() + book.skipped()) * MAX_SKIPPED_SHARE) {
            throw new UnusableFileException(book.skipped() + " unreadable lines");
        }
        return book;
    }

    private void use(RouteBook book, String source) {
        routeService.use(book);
        log.info("Callsign routes: {} from the {}", book.size(), source);
    }
}
