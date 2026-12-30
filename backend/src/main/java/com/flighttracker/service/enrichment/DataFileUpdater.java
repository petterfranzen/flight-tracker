package com.flighttracker.service.enrichment;

import org.slf4j.Logger;
import org.slf4j.LoggerFactory;

import java.io.ByteArrayInputStream;
import java.io.ByteArrayOutputStream;
import java.io.EOFException;
import java.io.IOException;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.SocketTimeoutException;
import java.net.URI;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.StandardCopyOption;
import java.nio.file.attribute.FileTime;
import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.TimeUnit;

/**
 * Keeps a copy of a public data file next to the database and hands what it
 * holds, a {@code B}, to whoever uses it.
 *
 * <p>The source is asked rarely and sends only a changed file. A new file
 * replaces the old one only after it has been read whole and looks right;
 * whatever goes wrong before that, the one already in use stays. A restart
 * reads the saved copy, so it needs no network. If the app stopped while it was
 * reading a new file, the next start waits before it asks again.
 */
abstract class DataFileUpdater<B> {

    static final Duration RETRY_AFTER_FAILURE = Duration.ofHours(1);
    /** With nothing at all the first retry comes this soon, and each one after waits twice as long, up to the hour. */
    static final Duration FIRST_RETRY_WITH_NOTHING = Duration.ofMinutes(2);
    /** The packed files are under 5 MB. */
    static final int MAX_DOWNLOAD_BYTES = 10_000_000;
    /** For the whole answer, however steadily it trickles in: the wait holds a scheduler thread. */
    static final Duration DOWNLOAD_LIMIT = Duration.ofMinutes(5);
    /** A new file with fewer than this share of the current entries is taken for a broken one. */
    static final double MIN_SHARE_OF_CURRENT = 0.8;
    /** More unreadable entries than this and the format has changed. */
    static final double MAX_SKIPPED_SHARE = 0.01;

    /** Files are read one at a time, whichever updater they belong to, so that their work space never adds up. */
    private static final Object READING = new Object();

    /** A file that arrived but can't be used: asking again soon would only fetch the same one. */
    private static final class UnusableFileException extends IOException {
        UnusableFileException(String message) {
            super(message);
        }
    }

    private final Logger log = LoggerFactory.getLogger(getClass());

    /** What the file holds, for the log: "routes". */
    private final String contents;
    private final Clock clock;
    private final Path file;
    /** The source's tag for the saved copy, when it dates its files with tags instead of times. */
    private final Path tagFile;
    /** There while a new file is being read, so a start can tell that the last one didn't get through it. */
    private final Path reading;
    private final URI url;
    private final Duration checkEvery;
    private final boolean downloadEnabled;
    private final int minEntries;

    private boolean savedCopyTried;
    private Instant nextCheck = Instant.EPOCH;
    private Duration retryWithNothing = FIRST_RETRY_WITH_NOTHING;

    DataFileUpdater(String contents, Clock clock, String dbPath, String fileName, String url, Duration checkEvery,
                    boolean downloadEnabled, int minEntries) {
        this.contents = contents;
        this.clock = clock;
        this.file = Path.of(dbPath).toAbsolutePath().resolveSibling(fileName);
        this.tagFile = file.resolveSibling(fileName + ".etag");
        this.reading = file.resolveSibling(fileName + ".reading");
        this.url = URI.create(url);
        this.checkEvery = checkEvery;
        this.downloadEnabled = downloadEnabled;
        this.minEntries = minEntries;
    }

    /** Reads a packed file. Throws EOFException when it is cut short, any other IOException when it is the wrong thing. */
    abstract B read(InputStream packed) throws IOException;

    abstract int size(B book);

    /** Entries that could not be read. */
    abstract int skipped(B book);

    /** Entries in use now. */
    abstract int currentSize();

    abstract void use(B book);

    /** For a schedule that runs every minute; it rarely has anything to do, see {@link #nextCheck}. */
    final void runIfDue() {
        if (!savedCopyTried) {
            savedCopyTried = true;
            readSavedCopy();
            nextCheck = firstCheck();
        }
        Instant now = clock.instant();
        if (!downloadEnabled || now.isBefore(nextCheck)) return;
        nextCheck = now.plus(checkEvery);   // holds if check() ends in an Error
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
                log.warn("The app stopped while reading a new {} file; not asking again before {}", contents, next);
            }
            return next;
        } catch (IOException e) {
            return Instant.EPOCH;
        }
    }

    private Duration waitAfterUnusableFile() {
        return currentSize() == 0 ? RETRY_AFTER_FAILURE : checkEvery;
    }

    private void readSavedCopy() {
        if (!Files.exists(file)) return;
        try (InputStream in = Files.newInputStream(file)) {
            use(readChecked(in), "saved copy");
        } catch (IOException | RuntimeException e) {
            log.warn("Saved {} file can't be used, waiting for a new one: {}", contents, e.toString());
        }
    }

    /** Asks for a newer file and takes it into use; says how long to wait before asking again. */
    private Duration check() {
        try {
            HttpURLConnection connection = open();
            try {
                long deadline = System.nanoTime() + downloadLimit().toNanos();
                int status = responseCode(connection, deadline);
                if (status == HttpURLConnection.HTTP_NOT_MODIFIED) return checkEvery;
                if (status != HttpURLConnection.HTTP_OK) throw new IOException("HTTP " + status);
                byte[] data = download(connection, deadline);
                B book = readNew(data);
                if (size(book) < currentSize() * MIN_SHARE_OF_CURRENT) {
                    throw new UnusableFileException(size(book) + " " + contents + ", where the current file has " + currentSize());
                }
                save(data, connection.getLastModified(), connection.getHeaderField("ETag"));
                use(book, "new file");
                return checkEvery;
            } finally {
                connection.disconnect();
            }
        } catch (UnusableFileException e) {
            log.warn("New {} file rejected, keeping the current {}: {}", contents, currentSize(), e.getMessage());
            return waitAfterUnusableFile();
        } catch (IOException | RuntimeException e) {
            log.warn("Could not update the {} file, keeping the current {}: {}", contents, currentSize(), e.toString());
            return retryAfterFailure();
        }
    }

    private Duration retryAfterFailure() {
        if (currentSize() > 0) return RETRY_AFTER_FAILURE;
        Duration wait = retryWithNothing;
        Duration twice = wait.multipliedBy(2);
        retryWithNothing = twice.compareTo(RETRY_AFTER_FAILURE) < 0 ? twice : RETRY_AFTER_FAILURE;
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
        if (currentSize() > 0 && Files.exists(file)) {
            if (Files.exists(tagFile)) {
                connection.setRequestProperty("If-None-Match", Files.readString(tagFile));
            } else {
                connection.setIfModifiedSince(Files.getLastModifiedTime(file).toMillis());
            }
        }
        return connection;
    }

    /** The read timeout starts over with every byte, so a slow answer needs a limit of its own. */
    Duration downloadLimit() {
        return DOWNLOAD_LIMIT;
    }

    private SocketTimeoutException tooSlow() {
        return new SocketTimeoutException("not finished after " + downloadLimit());
    }

    private int responseCode(HttpURLConnection connection, long deadline) throws IOException {
        // The headers are read inside one call, so only closing the connection ends it early.
        CompletableFuture<Void> tooLate = CompletableFuture.runAsync(connection::disconnect,
                CompletableFuture.delayedExecutor(deadline - System.nanoTime(), TimeUnit.NANOSECONDS));
        try {
            return connection.getResponseCode();
        } catch (IOException e) {
            throw System.nanoTime() >= deadline ? tooSlow() : e;
        } finally {
            tooLate.cancel(false);
        }
    }

    private byte[] download(HttpURLConnection connection, long deadline) throws IOException {
        try (InputStream body = connection.getInputStream()) {
            ByteArrayOutputStream received = new ByteArrayOutputStream();
            byte[] part = new byte[16_384];
            for (int n; (n = body.read(part)) >= 0; ) {
                if (System.nanoTime() >= deadline) {
                    connection.disconnect();
                    throw tooSlow();
                }
                received.write(part, 0, n);
                if (received.size() > MAX_DOWNLOAD_BYTES) {
                    throw new UnusableFileException("larger than " + MAX_DOWNLOAD_BYTES + " bytes");
                }
            }
            byte[] data = received.toByteArray();
            // The stream just ends when the connection is lost halfway.
            long announced = connection.getContentLengthLong();
            if (announced >= 0 && data.length < announced) {
                throw new EOFException("download cut off after " + data.length + " of " + announced + " bytes");
            }
            return data;
        }
    }

    /**
     * Written beside the current file and moved over it, so a crash never leaves half a file. The
     * source's date or, when it gives none, its tag lets the next request ask for anything newer. The
     * tag goes first and comes back last: a copy without one is only fetched once more than needed.
     */
    private void save(byte[] data, long modified, String tag) throws IOException {
        Path part = file.resolveSibling(file.getFileName() + ".part");
        Files.createDirectories(file.getParent());
        Files.write(part, data);
        Files.setLastModifiedTime(part, FileTime.fromMillis(modified > 0 ? modified : clock.millis()));
        Files.deleteIfExists(tagFile);
        Files.move(part, file, StandardCopyOption.REPLACE_EXISTING, StandardCopyOption.ATOMIC_MOVE);
        if (modified <= 0 && tag != null) Files.writeString(tagFile, tag);
    }

    private B readNew(byte[] data) throws IOException {
        synchronized (READING) {    // the mark is for this file alone, not for one it had to wait for
            Files.createDirectories(file.getParent());
            Files.writeString(reading, "");
            Files.setLastModifiedTime(reading, FileTime.fromMillis(clock.millis()));
            try {
                B book = readChecked(new ByteArrayInputStream(data));
                Files.delete(reading);
                return book;
            } catch (IOException | RuntimeException e) {    // not an Error: then the mark stays for the next start
                Files.deleteIfExists(reading);
                throw e;
            }
        }
    }

    private B readChecked(InputStream in) throws IOException {
        B book;
        try {
            synchronized (READING) {
                book = read(in);
            }
        } catch (EOFException e) {
            throw e;    // cut short on the way, so worth fetching again
        } catch (IOException e) {
            throw new UnusableFileException(e.toString());
        }
        if (size(book) < minEntries) {
            throw new UnusableFileException("only " + size(book) + " " + contents);
        }
        if (skipped(book) > (size(book) + skipped(book)) * MAX_SKIPPED_SHARE) {
            throw new UnusableFileException(skipped(book) + " unreadable entries");
        }
        return book;
    }

    private void use(B book, String source) {
        use(book);
        log.info("{} {} from the {}", size(book), contents, source);
    }
}
