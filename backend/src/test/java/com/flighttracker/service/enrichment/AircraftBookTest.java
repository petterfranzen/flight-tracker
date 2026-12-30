package com.flighttracker.service.enrichment;

import org.junit.jupiter.api.Test;

import java.io.ByteArrayInputStream;
import java.io.EOFException;
import java.io.IOException;
import java.util.Arrays;
import java.util.stream.IntStream;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

class AircraftBookTest {

    private static AircraftBook read(byte[] file) throws IOException {
        return AircraftBook.read(new ByteArrayInputStream(file));
    }

    private static AircraftBook json(String json) throws IOException {
        return read(AircraftFiles.zip(AircraftBook.ENTRY, json));
    }

    @Test
    void findsAnAircraftByItsAddressInEitherCase() throws IOException {
        AircraftBook book = read(AircraftFiles.of("4CA536|EI-SCI|A20N", "000001|N1|C172|172M", "FFFFFF|SE-ROC|A388|Airbus A380-861"));

        assertThat(book.size()).isEqualTo(3);
        assertThat(book.find("4ca536")).isEqualTo(new AircraftInfo("Airbus A320neo", "EI-SCI", null, "A20N"));
        assertThat(book.find("4CA536")).isEqualTo(book.find("4ca536"));
        assertThat(book.find("000001")).isEqualTo(new AircraftInfo("Cessna 172 Skyhawk", "N1", null, "C172"));
        assertThat(book.find("ffffff")).isEqualTo(new AircraftInfo("Airbus A380-800", "SE-ROC", null, "A388"));
        for (String unknown : new String[]{"4ca537", "4ca535", "000000", "~4ca53", "4ca5", "", null}) {
            assertThat(book.find(unknown)).as("%s", unknown).isNull();
        }
    }

    @Test
    void holdsMoreAircraftThanItStartsWithRoomFor() throws IOException {
        AircraftBook book = read(AircraftFiles.of(IntStream.range(0, 70_000)
                .mapToObj(i -> "%06X|REG-%d|B738".formatted(i * 7, i)).toArray(String[]::new)));

        assertThat(book.size()).isEqualTo(70_000);
        assertThat(IntStream.range(0, 70_000)).allMatch(i -> book.find("%06x".formatted(i * 7)).registration().equals("REG-" + i));
    }

    @Test
    void aTypeMayBeMissing_andAnythingElseThatIsNotAnAircraftIsSkipped() throws IOException {
        AircraftBook book = json("""
                {"4CA536":{"r":"EI-SCI","t":""},"4CA537":{"r":"EI-SCJ","new":{"a":[1,{"r":"X"}]},"t":"A20N"},
                 "4CA538":{"t":"A20N"},"4CA539":{"r":"","t":"A20N"},"4CA53":{"r":"EI-SCK"},"4CA53G":{"r":"EI-SCL"},
                 "4CA53A":"EI-SCM","4CA53B":{"r":"E\\u0007I","t":"A20N"},"4CA53C":{"r":7}}""");

        assertThat(book.size()).isEqualTo(2);
        assertThat(book.skipped()).isEqualTo(7);
        assertThat(book.find("4ca536")).isEqualTo(new AircraftInfo(null, "EI-SCI", null, null));
        assertThat(book.find("4ca537").model()).isEqualTo("Airbus A320neo");
    }

    @Test
    void rejectsWhatIsNotAWholeAircraftFile() {
        byte[] whole = AircraftFiles.of(IntStream.range(0, 500).mapToObj(i -> "%06X|REG-%d|B738".formatted(i, i * 31)).toArray(String[]::new));
        assertThatThrownBy(() -> read(Arrays.copyOf(whole, whole.length / 2))).isInstanceOf(EOFException.class);
        assertThatThrownBy(() -> read("not a zip file".getBytes())).isInstanceOf(IOException.class).hasMessageContaining("no aircrafts.json");
        assertThatThrownBy(() -> read(AircraftFiles.zip("other.json", "{}"))).isInstanceOf(IOException.class).hasMessageContaining("no aircrafts.json");
        for (String broken : new String[]{"[]", "", "{\"4CA536\":{\"r\":\"EI-SCI\"}", "{\"4CA536\":{\"r\":oops}}", "<html>"}) {
            assertThatThrownBy(() -> json(broken)).as(broken).isInstanceOf(IOException.class);
        }
    }

    @Test
    void aDamagedFileIsNotUsed() {
        byte[] file = AircraftFiles.of(IntStream.range(0, 500).mapToObj(i -> "%06X|REG-%d|B738".formatted(i, i * 31)).toArray(String[]::new));
        file[file.length / 2] ^= 0x10;
        assertThatThrownBy(() -> read(file)).isInstanceOf(IOException.class);
    }

    @Test
    void stopsAtAFileThatUnpacksWithoutEnd() {
        byte[] bomb = AircraftFiles.zip("padding.json", " ".repeat((int) AircraftBook.MAX_UNPACKED_BYTES + 1));
        assertThat(bomb.length).isLessThan(1_000_000);
        assertThatThrownBy(() -> read(bomb)).isInstanceOf(IOException.class).hasMessageContaining("too large");
    }

    @Test
    void aTextOrANameThatIsTooLong_makesTheFileUnusable() throws IOException {
        String longest = "x".repeat(AircraftBook.MAX_TEXT_LENGTH);
        assertThat(read(AircraftFiles.of("4CA536|EI-SCI|A20N|" + longest)).size()).isEqualTo(1);

        String far = longest.repeat(100);
        assertThatThrownBy(() -> read(AircraftFiles.of("4CA536|EI-SCI|A20N|" + far))).isInstanceOf(IOException.class);
        assertThatThrownBy(() -> read(AircraftFiles.of(far + "|EI-SCI|A20N"))).isInstanceOf(IOException.class);
    }

    @Test
    void theNumberOfAircraftHasALimit() throws IOException {
        StringBuilder json = new StringBuilder("{");
        for (int i = 0; i < AircraftBook.MAX_ROWS; i++) json.append("\"%06X\":{\"r\":\"N1\"},".formatted(i));
        String full = json.toString();

        assertThat(read(AircraftFiles.zip(AircraftBook.ENTRY, full.substring(0, full.length() - 1) + "}")).size())
                .isEqualTo(AircraftBook.MAX_ROWS);
        assertThatThrownBy(() -> read(AircraftFiles.zip(AircraftBook.ENTRY, full + "\"FFFFFF\":{\"r\":\"N1\"}}")))
                .isInstanceOf(IOException.class).hasMessageContaining("too many rows");
    }

    @Test
    void theTextOfAllTypesHasALimit() throws IOException {
        String maker = "Maker" + "x".repeat(AircraftBook.MAX_TEXT_LENGTH - 11);
        int fits = AircraftBook.MAX_TYPE_LETTERS / AircraftBook.MAX_TEXT_LENGTH;
        String[] aircraft = IntStream.rangeClosed(0, fits)
                .mapToObj(i -> "%06X|REG-%d||%s %05d".formatted(i, i, maker, i)).toArray(String[]::new);

        assertThat(read(AircraftFiles.of(Arrays.copyOf(aircraft, fits))).size()).isEqualTo(fits);
        assertThatThrownBy(() -> read(AircraftFiles.of(aircraft)))
                .isInstanceOf(IOException.class).hasMessageContaining("too much text in its types");
        // The same text on every plane is held once.
        String[] same = IntStream.rangeClosed(0, fits).mapToObj(i -> "%06X|REG-%d||%s 1".formatted(i, i, maker)).toArray(String[]::new);
        assertThat(read(AircraftFiles.of(same)).size()).isEqualTo(fits + 1);
    }

    @Test
    void theTextOfAllRegistrationsHasALimit() throws IOException {
        int longest = 20;
        StringBuilder json = new StringBuilder("{");
        for (int i = 0; i < AircraftBook.MAX_LETTERS / longest; i++) {
            json.append("\"%06X\":{\"r\":\"%020d\"},".formatted(i, i));
        }
        String full = json.toString();

        assertThat(read(AircraftFiles.zip(AircraftBook.ENTRY, full.substring(0, full.length() - 1) + "}")).size())
                .isEqualTo(AircraftBook.MAX_LETTERS / longest);
        assertThatThrownBy(() -> read(AircraftFiles.zip(AircraftBook.ENTRY, full + "\"FFFFFF\":{\"r\":\"N1\"}}")))
                .isInstanceOf(IOException.class).hasMessageContaining("too much text in its registrations");
    }
}
