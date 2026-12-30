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
import java.time.Clock;
import java.time.Duration;
import java.time.Instant;

import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.when;

class BackupStatusReaderTest {

    private static final Instant NOW = Instant.parse("2027-01-02T12:00:00Z");
    private static final Instant OWN = Instant.parse("2027-01-02T03:10:00Z");
    private static final Instant OTHER = Instant.parse("2027-01-01T04:00:00Z");
    private static final String BOTH =
            "{\"flight-tracker\":\"2027-01-02T03:10:00Z\",\"dinner-planner\":\"2027-01-01T04:00:00Z\"}";

    @TempDir
    Path dir;

    private final JsonMapper mapper = JsonMapper.builder().build();
    private final Clock clock = mock(Clock.class);
    private Path file;
    private BackupStatusReader reader;

    @BeforeEach
    void setUp() {
        when(clock.instant()).thenReturn(NOW);
        file = dir.resolve("status.json");
        reader = new BackupStatusReader(file, mapper, clock);
    }

    @Test
    void bothTimes() throws IOException {
        Files.writeString(file, BOTH);
        assertThat(reader.times()).contains(new BackupTimes(OWN, OTHER));
    }

    @Test
    void anAppWithoutAUsableTimeIsLeftOut() throws IOException {
        Files.writeString(file, "{\"flight-tracker\":\"2027-01-02T03:10:00Z\",\"dinner-planner\":\"soon\"}");
        assertThat(reader.times()).contains(new BackupTimes(OWN, null));
    }

    @Test
    void nothingElseInTheFileIsPassedOn() throws IOException {
        Files.writeString(file, BOTH.replace("{", "{\"host\":\"secret.example\",\"error\":\"details\","));
        String health = mapper.writeValueAsString(new HealthStatus("UP", "dev", "UP", null, 0, 0, reader.times().orElseThrow()));
        assertThat(health).endsWith(
                "\"backups\":{\"flight-tracker\":\"2027-01-02T03:10:00Z\",\"dinner-planner\":\"2027-01-01T04:00:00Z\"}}");
    }

    @Test
    void aMissingFileOrADirectoryIsNoAnswerAndLeavesTheFieldOut() throws IOException {
        assertThat(reader.times()).isEmpty();
        assertThat(new BackupStatusReader(dir, mapper, clock).times()).isEmpty();
        assertThat(mapper.writeValueAsString(new HealthStatus("UP", "dev", "UP", null, 0, 0, null))).doesNotContain("backups");
    }

    @ParameterizedTest
    @ValueSource(strings = {"", "{", "null", "[]", "\"text\"", "{}", "{\"flight-tracker\":\"yesterday\"}",
            "{\"flight-tracker\":1798858800}", "{\"flight-tracker\":{}}",
            "{\"another-app\":\"2027-01-02T03:10:00Z\"}"})
    void aBrokenFileIsNoAnswer(String content) throws IOException {
        Files.writeString(file, content);
        assertThat(reader.times()).isEmpty();
    }

    @Test
    void aFileThatIsTooLargeIsNoAnswer() throws IOException {
        Files.writeString(file, BOTH + " ".repeat(BackupStatusReader.MAX_BYTES));
        assertThat(reader.times()).isEmpty();
    }

    @Test
    void theFileIsReadAgainOnlyAfterFiveMinutes() throws IOException {
        assertThat(reader.times()).isEmpty();
        Files.writeString(file, BOTH);
        when(clock.instant()).thenReturn(NOW.plus(BackupStatusReader.KEEP).minus(Duration.ofSeconds(1)));
        assertThat(reader.times()).isEmpty();
        when(clock.instant()).thenReturn(NOW.plus(BackupStatusReader.KEEP));
        assertThat(reader.times()).isPresent();
        Files.delete(file);
        assertThat(reader.times()).isPresent();
    }
}
