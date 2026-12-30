package com.flighttracker.service.enrichment;

import com.sun.net.httpserver.HttpServer;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

import java.io.IOException;
import java.net.InetAddress;
import java.net.InetSocketAddress;
import java.nio.file.Files;
import java.nio.file.Path;
import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.util.ArrayList;
import java.util.List;
import java.util.stream.IntStream;

import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.when;

/**
 * What the aircraft file does differently from the routes file (RouteFileUpdaterTest has the rest,
 * which they share): its server names versions by ETag and gives no date.
 */
class AircraftFileUpdaterTest {

    private static final Instant NOW = Instant.parse("2027-01-02T12:00:00Z");
    private static final byte[] TEN = file(10);

    @TempDir
    Path dir;
    private final Clock clock = mock(Clock.class);
    /** The If-None-Match of each request, or "none". */
    private final List<String> requests = new ArrayList<>();
    private HttpServer server;
    private volatile String tag = "\"one\"";
    private volatile byte[] body = TEN;
    private volatile boolean dripping;

    @BeforeEach
    void setUp() throws IOException {
        now(Duration.ZERO);
        server = HttpServer.create(new InetSocketAddress(InetAddress.getLoopbackAddress(), 0), 0);
        server.createContext("/", exchange -> {
            String known = exchange.getRequestHeaders().getFirst("If-None-Match");
            requests.add(known == null ? "none" : known);
            exchange.getResponseHeaders().set("ETag", tag);
            if (tag.equals(known)) {
                exchange.sendResponseHeaders(304, -1);
            } else if (dripping) {
                exchange.sendResponseHeaders(200, body.length);
                RouteFileUpdaterTest.drip(body, exchange.getResponseBody());
            } else {
                exchange.sendResponseHeaders(200, body.length);
                exchange.getResponseBody().write(body);
            }
            exchange.close();
        });
        server.start();
    }

    @AfterEach
    void tearDown() {
        server.stop(0);
    }

    private static byte[] file(int aircraft) {
        return AircraftFiles.of(IntStream.range(0, aircraft).mapToObj(i -> "%06X|SE-%d|B738".formatted(i, i)).toArray(String[]::new));
    }

    private void now(Duration sinceStart) {
        when(clock.instant()).thenReturn(NOW.plus(sinceStart));
        when(clock.millis()).thenReturn(NOW.plus(sinceStart).toEpochMilli());
    }

    /** As after a start: a new directory with nothing in it. */
    private final class Run {
        final AircraftDirectory directory = new AircraftDirectory();
        final AircraftFileUpdater updater = new AircraftFileUpdater(directory, clock, dir.resolve("ft.db").toString(),
                "http://127.0.0.1:" + server.getAddress().getPort() + "/aircraft.zip", 5) {
            @Override
            Duration downloadLimit() {
                return dripping ? Duration.ofMillis(300) : super.downloadLimit();
            }
        };

        Run tickAt(Duration sinceStart) {
            now(sinceStart);
            updater.tick();
            return this;
        }
    }

    private Path saved() {
        return dir.resolve(AircraftFileUpdater.FILE_NAME);
    }

    @Test
    void asksEveryThreeDays_andOnlyForAnotherVersion() throws IOException {
        Run run = new Run().tickAt(Duration.ZERO);
        assertThat(run.directory.size()).isEqualTo(10);
        assertThat(run.directory.knows("000009")).isTrue();

        run.tickAt(Duration.ofHours(71));
        assertThat(requests).containsExactly("none");
        run.tickAt(Duration.ofDays(3));
        assertThat(requests).containsExactly("none", "\"one\"");
        assertThat(run.directory.size()).isEqualTo(10);

        tag = "\"two\"";
        body = file(12);
        run.tickAt(Duration.ofDays(6));
        assertThat(requests).hasSize(3);
        assertThat(run.directory.size()).isEqualTo(12);
        assertThat(Files.readAllBytes(saved())).isEqualTo(body);

        run.tickAt(Duration.ofDays(9));
        assertThat(requests).last().isEqualTo("\"two\"");
    }

    @Test
    void aRestart_usesTheSavedCopyAndItsVersion() {
        new Run().tickAt(Duration.ZERO);

        Run restarted = new Run().tickAt(Duration.ofDays(4));

        assertThat(restarted.directory.size()).isEqualTo(10);
        restarted.tickAt(Duration.ofDays(4).plusMinutes(1));
        assertThat(requests).containsExactly("none", "\"one\"");
    }

    @Test
    void aMuchSmallerOrBrokenFile_isNotTakenIntoUse() throws IOException {
        Run run = new Run().tickAt(Duration.ZERO);
        byte[][] bad = {file(7), file(4), "<html>".getBytes(), AircraftFiles.zip("other.json", "{}")};
        for (int i = 0; i < bad.length; i++) {
            tag = "\"bad" + i + "\"";
            body = bad[i];
            run.tickAt(Duration.ofDays(3L * (i + 1)));
            assertThat(requests).hasSize(i + 2);
            assertThat(run.directory.size()).as("bad file %d", i).isEqualTo(10);
            assertThat(Files.readAllBytes(saved())).isEqualTo(TEN);
        }
        assertThat(new Run().tickAt(Duration.ofDays(13)).directory.size()).isEqualTo(10);
    }

    @Test
    void aDownloadThatDrips_isGivenUp_andTheSavedCopyStays() throws IOException {
        Run run = new Run().tickAt(Duration.ZERO);
        tag = "\"two\"";
        body = file(12);
        dripping = true;

        run.tickAt(Duration.ofDays(3));
        assertThat(requests).hasSize(2);
        assertThat(run.directory.size()).isEqualTo(10);
        assertThat(Files.readAllBytes(saved())).isEqualTo(TEN);
    }
}
