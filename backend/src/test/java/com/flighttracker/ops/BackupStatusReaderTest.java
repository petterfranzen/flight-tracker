package com.flighttracker.ops;

import com.flighttracker.dto.BackupTimes;
import com.flighttracker.dto.HealthStatus;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.ValueSource;
import tools.jackson.databind.json.JsonMapper;

import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.time.Duration;
import java.time.Instant;
import java.util.Optional;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicReference;
import java.util.concurrent.locks.LockSupport;

import static org.assertj.core.api.Assertions.assertThat;
import static org.awaitility.Awaitility.await;
import static org.junit.jupiter.api.Assertions.assertTimeoutPreemptively;

class BackupStatusReaderTest {

    private static final Instant OWN = Instant.parse("2027-01-02T03:10:00Z");
    private static final Instant OTHER = Instant.parse("2027-01-01T04:00:00Z");
    private static final String BOTH =
            "{\"flight-tracker\":\"2027-01-02T03:10:00Z\",\"dinner-planner\":\"2027-01-01T04:00:00Z\"}";

    @TempDir
    Path dir;

    private final JsonMapper mapper = JsonMapper.builder().build();
    private Path file;
    private BackupStatusReader reader;

    @BeforeEach
    void setUp() {
        file = dir.resolve("status.json");
        reader = new BackupStatusReader(file.toString(), mapper);
    }

    @Test
    void bothTimes() throws IOException {
        Files.writeString(file, BOTH);
        assertThat(read(reader)).contains(new BackupTimes(OWN, OTHER));
    }

    @Test
    void anAppWithoutAUsableTimeIsLeftOut() throws IOException {
        Files.writeString(file, "{\"flight-tracker\":\"2027-01-02T03:10:00Z\",\"dinner-planner\":\"soon\"}");
        assertThat(read(reader)).contains(new BackupTimes(OWN, null));
    }

    @Test
    void nothingElseInTheFileIsPassedOn() throws IOException {
        Files.writeString(file, BOTH.replace("{", "{\"host\":\"secret.example\",\"error\":\"details\","));
        String health = mapper.writeValueAsString(new HealthStatus("UP", "dev", "UP", null, 0, 0, read(reader).orElseThrow()));
        assertThat(health).endsWith(
                "\"backups\":{\"flight-tracker\":\"2027-01-02T03:10:00Z\",\"dinner-planner\":\"2027-01-01T04:00:00Z\"}}");
    }

    @Test
    void aMissingFileOrADirectoryIsNoAnswerAndLeavesTheFieldOut() throws IOException {
        assertThat(read(reader)).isEmpty();
        assertThat(read(new BackupStatusReader(dir.toString(), mapper))).isEmpty();
        assertThat(mapper.writeValueAsString(new HealthStatus("UP", "dev", "UP", null, 0, 0, null))).doesNotContain("backups");
    }

    @ParameterizedTest
    @ValueSource(strings = {"", "{", "null", "[]", "\"text\"", "{}", "{\"flight-tracker\":\"yesterday\"}",
            "{\"flight-tracker\":1798858800}", "{\"flight-tracker\":{}}",
            "{\"flight-tracker\":\"+999999999-12-31T23:59:59Z\"}", "{\"flight-tracker\":\"2027-01-02T03:10:00+01:00\"}",
            "{\"flight-tracker\":\"2027-13-02T03:10:00Z\"}",
            "{\"another-app\":\"2027-01-02T03:10:00Z\"}"})
    void aBrokenFileIsNoAnswer(String content) throws IOException {
        Files.writeString(file, content);
        assertThat(read(reader)).isEmpty();
    }

    @Test
    void aFileThatIsTooLargeIsNoAnswer() throws IOException {
        Files.writeString(file, BOTH + " ".repeat(BackupStatusReader.MAX_BYTES));
        assertThat(read(reader)).isEmpty();
    }

    /** The endpoint answers from memory, whatever the file does; the app can still stop. */
    @Test
    void aReadThatHangsKeepsTheLastTimesAndHoldsNobodyUp() throws Exception {
        Files.writeString(file, BOTH);
        CountDownLatch hanging = new CountDownLatch(1);
        AtomicReference<Thread> thread = new AtomicReference<>();
        BackupStatusReader slow = new BackupStatusReader(file.toString(), mapper) {
            @Override
            byte[] content(Path path) throws IOException {
                if (times().isEmpty()) return super.content(path);
                thread.set(Thread.currentThread());
                hanging.countDown();
                while (true) LockSupport.park(); // like an open that never returns, interrupted or not
            }
        };
        slow.refresh();
        slow.start();
        assertThat(hanging.await(10, TimeUnit.SECONDS)).isTrue();

        assertTimeoutPreemptively(Duration.ofSeconds(2), () -> {
            assertThat(slow.times()).contains(new BackupTimes(OWN, OTHER));
            slow.stop();
        });
        assertThat(thread.get().isDaemon()).isTrue();
    }

    @Test
    void theFirstReadComesAtStart() throws IOException {
        Files.writeString(file, BOTH);
        reader.start();
        await().untilAsserted(() -> assertThat(reader.times()).contains(new BackupTimes(OWN, OTHER)));
        reader.stop();
    }

    @ParameterizedTest
    @ValueSource(strings = {"", " ", "\0"})
    void anEmptyOrImpossibleSettingIsNoAnswer(String setting) {
        BackupStatusReader off = new BackupStatusReader(setting, mapper);
        off.start();
        assertThat(read(off)).isEmpty();
        off.stop();
    }

    private static Optional<BackupTimes> read(BackupStatusReader reader) {
        reader.refresh();
        return reader.times();
    }
}
