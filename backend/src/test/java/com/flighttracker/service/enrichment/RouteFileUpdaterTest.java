package com.flighttracker.service.enrichment;

import com.sun.net.httpserver.HttpServer;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.InetAddress;
import java.net.InetSocketAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.attribute.FileTime;
import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.List;
import java.util.concurrent.locks.LockSupport;
import java.util.stream.IntStream;
import java.util.stream.Stream;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.when;

/** Fetching the routes file politely, and never losing working routes to a bad one. */
class RouteFileUpdaterTest {

    private static final Instant NOW = Instant.parse("2026-10-01T12:00:00Z");
    private static final String MODIFIED = "Thu, 01 Oct 2026 03:00:00 GMT";
    private static final byte[] TEN = file(10);

    @TempDir
    Path dir;
    private final CallsignRouteService routes = new CallsignRouteService(null, null);
    private final Clock clock = mock(Clock.class);
    /** The If-Modified-Since of each request, or "none". */
    private final List<String> requests = new ArrayList<>();
    private HttpServer server;
    private volatile int status = 200;
    private volatile byte[] body = TEN;
    /** Bytes sent before the connection drops, or -1 for all of them. */
    private volatile int cutAt = -1;
    /** Every byte arrives, but one at a time. */
    private volatile boolean dripping;

    @BeforeEach
    void setUp() throws IOException {
        now(Duration.ZERO);
        server = HttpServer.create(new InetSocketAddress(InetAddress.getLoopbackAddress(), 0), 0);
        server.setExecutor(task -> Thread.ofVirtual().start(task));    // a dripping answer must not hold up the next
        server.createContext("/", exchange -> {
            String since = exchange.getRequestHeaders().getFirst("If-Modified-Since");
            requests.add(since == null ? "none" : since);
            exchange.getResponseHeaders().set("Last-Modified", MODIFIED);
            if (dripping) {
                exchange.sendResponseHeaders(200, body.length);
                drip(body, exchange.getResponseBody());
                exchange.close();
                return;
            }
            if (status == 200) {
                exchange.sendResponseHeaders(200, body.length);
                exchange.getResponseBody().write(body, 0, cutAt < 0 ? body.length : cutAt);
            } else {
                exchange.sendResponseHeaders(status, -1);
            }
            exchange.close();
        });
        server.start();
    }

    @AfterEach
    void tearDown() {
        server.stop(0);
    }

    private static byte[] file(int routes) {
        return RouteFiles.of(IntStream.range(0, routes).mapToObj(i -> "SAS" + i + " ESSA-EGLL").toArray(String[]::new));
    }

    private void now(Duration sinceStart) {
        when(clock.instant()).thenReturn(NOW.plus(sinceStart));
        when(clock.millis()).thenReturn(NOW.plus(sinceStart).toEpochMilli());
    }

    private RouteFileUpdater updater(boolean download) {
        return new RouteFileUpdater(routes, clock, dir.resolve("ft.db").toString(),
                "http://127.0.0.1:" + server.getAddress().getPort() + "/routes.csv.gz", download, 5);
    }

    private interface Reader {
        RouteBook read(InputStream in) throws IOException;
    }

    private RouteFileUpdater updater(boolean download, Reader reader) {
        return new RouteFileUpdater(routes, clock, dir.resolve("ft.db").toString(),
                "http://127.0.0.1:" + server.getAddress().getPort() + "/routes.csv.gz", download, 5) {
            @Override
            RouteBook read(InputStream in) throws IOException {
                return reader.read(in);
            }
        };
    }

    /** All of it, at a pace that no read timeout notices, in about two seconds. */
    static void drip(byte[] bytes, OutputStream out) throws IOException {
        for (byte b : bytes) {
            out.write(b);
            out.flush();
            LockSupport.parkNanos(2_000_000_000L / bytes.length);
        }
    }

    private RouteFileUpdater impatientUpdater(String url) {
        return new RouteFileUpdater(routes, clock, dir.resolve("ft.db").toString(), url, true, 5) {
            @Override
            Duration downloadLimit() {
                return dripping ? Duration.ofMillis(300) : super.downloadLimit();
            }
        };
    }

    private Path saved() {
        return dir.resolve(RouteFileUpdater.FILE_NAME);
    }

    private void tickAt(RouteFileUpdater updater, Duration sinceStart) {
        now(sinceStart);
        updater.tick();
    }

    @Test
    void firstRun_downloadsUsesAndSavesTheFile() throws IOException {
        updater(true).tick();

        assertThat(routes.size()).isEqualTo(10);
        assertThat(Files.readAllBytes(saved())).isEqualTo(TEN);
        try (Stream<Path> files = Files.list(dir)) {
            assertThat(files).containsExactly(saved());
        }
        assertThat(requests).containsExactly("none");
    }

    @Test
    void asksOnceADay_andOnlyForANewerFile() {
        RouteFileUpdater updater = updater(true);
        updater.tick();
        status = 304;

        tickAt(updater, Duration.ofHours(23));
        assertThat(requests).hasSize(1);

        tickAt(updater, Duration.ofHours(24));
        assertThat(requests).containsExactly("none", MODIFIED);
        assertThat(routes.size()).isEqualTo(10);

        tickAt(updater, Duration.ofHours(47));
        assertThat(requests).hasSize(2);
    }

    @Test
    void aNewFile_replacesTheOldOne() throws IOException {
        RouteFileUpdater updater = updater(true);
        updater.tick();
        body = file(12);

        tickAt(updater, Duration.ofHours(24));

        assertThat(routes.size()).isEqualTo(12);
        assertThat(Files.readAllBytes(saved())).isEqualTo(body);
    }

    @Test
    void anUnreachableSource_keepsTheRoutesAndIsAskedAgainInAnHour() {
        RouteFileUpdater updater = updater(true);
        updater.tick();
        status = 503;

        tickAt(updater, Duration.ofHours(24));
        assertThat(routes.size()).isEqualTo(10);
        tickAt(updater, Duration.ofHours(24).plusMinutes(59));
        assertThat(requests).hasSize(2);
        tickAt(updater, Duration.ofHours(25));
        assertThat(requests).hasSize(3);
    }

    @Test
    void aCutOffDownload_isAskedForAgainInAnHour() throws IOException {
        RouteFileUpdater updater = updater(true);
        updater.tick();
        body = file(12);
        cutAt = body.length / 2;

        tickAt(updater, Duration.ofHours(24));
        assertThat(routes.size()).isEqualTo(10);
        assertThat(Files.readAllBytes(saved())).isEqualTo(TEN);
        tickAt(updater, Duration.ofHours(24).plusMinutes(59));
        assertThat(requests).hasSize(2);

        cutAt = -1;
        tickAt(updater, Duration.ofHours(25));
        assertThat(routes.size()).isEqualTo(12);
    }

    @Test
    void aFileThatEndsTooSoon_isAskedForAgainInAnHour() {
        RouteFileUpdater updater = updater(true);
        updater.tick();
        body = Arrays.copyOf(TEN, TEN.length - 9);   // the whole answer, but cut short at the source

        tickAt(updater, Duration.ofHours(24));
        assertThat(routes.size()).isEqualTo(10);
        tickAt(updater, Duration.ofHours(25));
        assertThat(requests).hasSize(3);
    }

    @Test
    void withNoRoutesAtAll_retriesComeSoonerAndThenSlowDownToTheHour() {
        cutAt = TEN.length / 2;
        RouteFileUpdater updater = updater(true);
        List<Integer> askedAtMinute = new ArrayList<>();
        for (int minute = 0; minute <= 190; minute++) {
            int before = requests.size();
            tickAt(updater, Duration.ofMinutes(minute));
            if (requests.size() > before) askedAtMinute.add(minute);
        }
        assertThat(askedAtMinute).containsExactly(0, 2, 6, 14, 30, 62, 122, 182);

        cutAt = -1;
        tickAt(updater, Duration.ofMinutes(242));
        assertThat(routes.size()).isEqualTo(10);
    }

    @Test
    void withNoRoutesAtAll_anUnusableFileIsAskedForAgainInAnHour() {
        body = file(4);
        RouteFileUpdater updater = updater(true);
        updater.tick();
        body = TEN;

        tickAt(updater, Duration.ofMinutes(59));
        assertThat(requests).hasSize(1);
        tickAt(updater, Duration.ofMinutes(60));
        assertThat(routes.size()).isEqualTo(10);
    }

    @Test
    void aBrokenOrShrunkenFile_isNotTakenIntoUseOrAskedForAgainSoon() throws IOException {
        RouteFileUpdater updater = updater(true);
        updater.tick();
        byte[][] bad = {
                RouteFiles.gzip("something else"),                               // not a routes file
                file(4),                                                         // under the minimum
                file(7),                                                         // under 80% of the current ten
                RouteFiles.gzip(RouteBook.HEADER + "\n" + "SAS1,,,,ESSA-EGLL\n".repeat(10) + "junk\n"),
        };
        for (int i = 0; i < bad.length; i++) {
            body = bad[i];
            tickAt(updater, Duration.ofDays(i + 1));
            assertThat(requests).hasSize(i + 2);
            assertThat(routes.size()).as("bad file %d", i).isEqualTo(10);
            assertThat(Files.readAllBytes(saved())).isEqualTo(TEN);
            tickAt(updater, Duration.ofDays(i + 1).plusHours(2));
            assertThat(requests).hasSize(i + 2);
        }
    }

    @Test
    void aRestart_usesTheSavedCopyWithoutTheNetwork() throws IOException {
        Files.write(saved(), TEN);
        updater(false).tick();

        assertThat(routes.size()).isEqualTo(10);
        assertThat(requests).isEmpty();
    }

    @Test
    void aBrokenSavedCopy_isReplacedWhateverItsDate() throws IOException {
        Files.write(saved(), new byte[]{1, 2, 3});
        updater(true).tick();

        assertThat(requests).containsExactly("none");
        assertThat(routes.size()).isEqualTo(10);
        assertThat(Files.readAllBytes(saved())).isEqualTo(TEN);
    }

    private void stoppedWhileReading(Duration sinceStart) throws IOException {
        Path mark = Files.createFile(dir.resolve(RouteFileUpdater.FILE_NAME + ".reading"));
        Files.setLastModifiedTime(mark, FileTime.from(NOW.plus(sinceStart)));
    }

    @Test
    void whileANewFileIsRead_aMarkIsThere_andItIsGoneAfterwards() throws IOException {
        Path mark = dir.resolve(RouteFileUpdater.FILE_NAME + ".reading");
        List<Boolean> marked = new ArrayList<>();
        RouteFileUpdater updater = updater(true, in -> {
            marked.add(Files.exists(mark));
            return RouteBook.read(in);
        });
        updater.tick();
        body = RouteFiles.gzip("something else");
        tickAt(updater, Duration.ofDays(1));

        assertThat(marked).containsExactly(true, true);
        assertThat(mark).doesNotExist();
    }

    @Test
    void anErrorWhileReading_leavesTheMark_andTheFileIsNotAskedForAgainThatDay() throws IOException {
        Files.write(saved(), TEN);
        boolean[] saved = {true};
        RouteFileUpdater updater = updater(true, in -> {
            if (!saved[0]) throw new OutOfMemoryError("test");
            saved[0] = false;
            return RouteBook.read(in);
        });
        assertThatThrownBy(updater::tick).isInstanceOf(OutOfMemoryError.class);
        assertThat(requests).hasSize(1);

        tickAt(updater, Duration.ofHours(1));
        tickAt(updater(true), Duration.ofHours(2));     // a restart
        assertThat(requests).hasSize(1);
        assertThat(routes.size()).isEqualTo(10);

        tickAt(updater(true), Duration.ofHours(24));    // and another, a day after the error
        assertThat(requests).hasSize(2);
        tickAt(updater(true), Duration.ofHours(25));    // that one went well: a start asks at once
        assertThat(requests).hasSize(3);
    }

    @Test
    void stoppedWhileReadingTheFirstFile_theNextStartAsksWithinTheHour() throws IOException {
        stoppedWhileReading(Duration.ofMinutes(-10));
        RouteFileUpdater updater = updater(true);
        updater.tick();
        tickAt(updater, Duration.ofMinutes(49));
        assertThat(requests).isEmpty();
        tickAt(updater, Duration.ofMinutes(50));
        assertThat(routes.size()).isEqualTo(10);
    }

    @Test
    void aMarkFromTheFuture_doesNotStretchTheWait() throws IOException {
        stoppedWhileReading(Duration.ofDays(900));
        RouteFileUpdater updater = updater(true);
        updater.tick();
        tickAt(updater, Duration.ofHours(1));
        assertThat(requests).hasSize(1);
    }

    @Test
    void aDownloadThatDrips_isGivenUp_andAskedForAgainInAnHour() throws IOException {
        updater(true).tick();
        body = file(12);
        dripping = true;
        RouteFileUpdater updater = impatientUpdater("http://127.0.0.1:" + server.getAddress().getPort() + "/");

        updater.tick();
        assertThat(requests).hasSize(2);
        assertThat(routes.size()).isEqualTo(10);
        assertThat(Files.readAllBytes(saved())).isEqualTo(TEN);

        dripping = false;
        tickAt(updater, Duration.ofMinutes(59));
        assertThat(requests).hasSize(2);
        tickAt(updater, Duration.ofHours(1));
        assertThat(routes.size()).isEqualTo(12);
    }

    @Test
    void headersThatDrip_areGivenUpToo() throws Exception {
        updater(true).tick();
        byte[] answer = file(12);
        dripping = true;
        try (ServerSocket slow = new ServerSocket(0, 5, InetAddress.getLoopbackAddress())) {
            Thread.ofVirtual().start(() -> {
                while (!slow.isClosed()) {
                    try (Socket socket = slow.accept()) {
                        drip(("HTTP/1.1 200 OK\r\nContent-Length: " + answer.length + "\r\n\r\n").getBytes(), socket.getOutputStream());
                        socket.getOutputStream().write(answer);
                    } catch (IOException e) {
                        // the updater hung up
                    }
                }
            });

            impatientUpdater("http://127.0.0.1:" + slow.getLocalPort() + "/").tick();
        }

        assertThat(routes.size()).isEqualTo(10);
        assertThat(Files.readAllBytes(saved())).isEqualTo(TEN);
    }
}
