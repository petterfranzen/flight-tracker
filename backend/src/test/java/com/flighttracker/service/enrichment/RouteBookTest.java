package com.flighttracker.service.enrichment;

import org.junit.jupiter.api.Test;

import java.io.ByteArrayInputStream;
import java.io.IOException;
import java.util.Arrays;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

class RouteBookTest {

    private static RouteBook read(byte[] file) throws IOException {
        return RouteBook.read(new ByteArrayInputStream(file));
    }

    @Test
    void findsEachCallsignsAirportsInOrder_whateverTheFilesOrder() {
        RouteBook book = RouteFiles.book("SAS99 ESSA-EGLL", "BAW1 EGLL-EINN-KJFK", "A1 ESSB-ESMS", "ZZZ9999Z ESMS-ESSB");

        assertThat(book.size()).isEqualTo(4);
        assertThat(book.airports("SAS99")).containsExactly("ESSA", "EGLL");
        assertThat(book.airports("BAW1")).containsExactly("EGLL", "EINN", "KJFK");
        assertThat(book.airports("A1")).containsExactly("ESSB", "ESMS");
        assertThat(book.airports("ZZZ9999Z")).containsExactly("ESMS", "ESSB");
    }

    @Test
    void unknownOrImpossibleCallsigns_haveNoAirports() {
        RouteBook book = RouteFiles.book("SAS99 ESSA-EGLL");

        for (String callsign : new String[]{"SAS9", "SAS999", "AAA1", "ZZZ1", "", "SAS-99", "sas99", "TOOLONG99", null}) {
            assertThat(book.airports(callsign)).as("%s", callsign).isEmpty();
        }
        assertThat(RouteBook.EMPTY.airports("SAS99")).isEmpty();
    }

    @Test
    void aNumberPaddedWithZeros_isFoundWithoutThem() {
        RouteBook book = RouteFiles.book("IBE265 LEMD-MMMX", "KAL82 KJFK-RKSI", "EVA7 KSFO-RCTP", "CAL61 RCTP-EDDF");

        assertThat(book.airports("IBE0265")).containsExactly("LEMD", "MMMX");
        assertThat(book.airports("KAL0082")).containsExactly("KJFK", "RKSI");
        assertThat(book.airports("EVA0007")).containsExactly("KSFO", "RCTP");
        assertThat(book.airports("CAL0061")).containsExactly("RCTP", "EDDF");
        assertThat(book.airports("CAL0610")).as("a zero at the end counts").isEmpty();
    }

    @Test
    void lettersAfterAPaddedNumber_areKept() {
        RouteBook book = RouteFiles.book("IBE5SA LEMD-LEBL", "IBE5 LEMD-EGLL", "IBE07LL LEMD-LFPO", "IBE7LL LEMD-EDDF");

        assertThat(book.airports("IBE05SA")).containsExactly("LEMD", "LEBL");
        assertThat(book.airports("IBE005SA")).containsExactly("LEMD", "LEBL");
        assertThat(book.airports("IBE05SB")).as("another callsign than IBE5").isEmpty();
        assertThat(book.airports("IBE07LL")).as("its own row comes first").containsExactly("LEMD", "LFPO");
    }

    @Test
    void thePaddedAndTheShortNumber_whenBothAreInTheFile_eachHaveTheirOwnRoute() {
        RouteBook book = RouteFiles.book("IBE0312 LEMD-EGLL", "IBE312 LEMD-SBGL");

        assertThat(book.airports("IBE0312")).containsExactly("LEMD", "EGLL");
        assertThat(book.airports("IBE312")).containsExactly("LEMD", "SBGL");
        assertThat(book.airports("IBE00312")).containsExactly("LEMD", "SBGL");
    }

    @Test
    void zerosThatMayMeanSomething_areKept() {
        RouteBook book = RouteFiles.book("IBESA LEMD-LEBL", "IBE0 LEMD-LEBL", "AB12 ESSA-ESMS", "ABCD12 ESSA-ESMS", "IBE LEMD-LEBL");

        for (String callsign : new String[]{"IBE0SA", "IBE000", "IBE00", "AB012", "ABCD012"}) {
            assertThat(book.airports(callsign)).as("%s", callsign).isEmpty();
        }
    }

    @Test
    void growsPastItsFirstSize() {
        String[] routes = new String[70_000];
        for (int i = 0; i < routes.length; i++) routes[i] = "X" + i + " ESSA-A" + i % 3000 + "-EGLL";
        RouteBook book = RouteFiles.book(routes);

        assertThat(book.size()).isEqualTo(70_000);
        for (int i : new int[]{0, 65_535, 65_536, 69_999}) {
            assertThat(book.airports("X" + i)).containsExactly("ESSA", "A" + i % 3000, "EGLL");
        }
    }

    @Test
    void linesWithoutACallsignAndTwoAirports_areCountedAndSkipped() throws IOException {
        RouteBook book = read(RouteFiles.gzip(RouteBook.HEADER + "\n"
                + "SAS1,SAS,1,SAS,ESSA-EGLL\n" + "SAS2,SAS,2,SAS,ESSA\n" + "SAS3,SAS,3\n" + "S/S4,SAS,4,SAS,ESSA-EGLL\n\n"));

        assertThat(book.size()).isEqualTo(1);
        assertThat(book.skipped()).isEqualTo(3);
    }

    @Test
    void anythingElseThanARoutesFile_isRefused() {
        byte[] whole = RouteFiles.of("SAS1 ESSA-EGLL", "SAS2 EGLL-ESSA");

        assertThatThrownBy(() -> read("<html>".getBytes())).isInstanceOf(IOException.class);
        assertThatThrownBy(() -> read(RouteFiles.gzip("Callsign,From,To\nSAS1,ESSA,EGLL\n")))
                .isInstanceOf(IOException.class).hasMessageContaining("header");
        assertThatThrownBy(() -> read(Arrays.copyOf(whole, whole.length - 10))).isInstanceOf(IOException.class);
    }

    @Test
    void aLineIsReadUpToItsLimit() throws IOException {
        String start = RouteBook.HEADER + "\nSAS1,SAS,1,SAS,ESSA-EGLL\n";
        String longest = "SAS2," + "x".repeat(RouteBook.MAX_LINE_LENGTH - 19) + ",2,S,ESSA-EGLL";
        assertThat(longest).hasSize(RouteBook.MAX_LINE_LENGTH);

        assertThat(read(RouteFiles.gzip(start + longest)).size()).isEqualTo(2);
        assertThatThrownBy(() -> read(RouteFiles.gzip(start + "x" + longest)))
                .isInstanceOf(IOException.class).hasMessageContaining("too long a line");
        assertThatThrownBy(() -> read(RouteFiles.gzip("x".repeat(RouteBook.MAX_LINE_LENGTH + 1))))
                .isInstanceOf(IOException.class).hasMessageContaining("too long a line");
    }

    @Test
    void theAirportsOfAllLinesHaveALimit() throws IOException {
        int perLine = 70;
        String airports = ",,,," + "A-".repeat(perLine - 1) + "B\n";
        StringBuilder file = new StringBuilder(RouteBook.HEADER + "\n");
        int lines = RouteBook.MAX_CALLS / perLine;
        for (int i = 0; i < lines; i++) file.append("SAS").append(i).append(airports);

        assertThat(read(RouteFiles.gzip(file.toString())).size()).isEqualTo(lines);
        file.append("SAS").append(lines).append(airports);
        assertThatThrownBy(() -> read(RouteFiles.gzip(file.toString())))
                .isInstanceOf(IOException.class).hasMessageContaining("too many calls");
    }

    @Test
    void theNumberOfCallsignsHasALimit() throws IOException {
        StringBuilder file = new StringBuilder(RouteBook.HEADER + "\n");
        for (int i = 0; i < RouteBook.MAX_ROWS; i++) file.append(i).append(",,,,A-B\n");

        RouteBook full = read(RouteFiles.gzip(file.toString()));
        assertThat(full.size()).isEqualTo(RouteBook.MAX_ROWS);
        assertThat(full.airports(String.valueOf(RouteBook.MAX_ROWS - 1))).containsExactly("A", "B");
        file.append("SAS1,,,,A-B\n");
        assertThatThrownBy(() -> read(RouteFiles.gzip(file.toString())))
                .isInstanceOf(IOException.class).hasMessageContaining("too many rows");
    }

    @Test
    void theNumberOfDifferentAirportsHasALimit() throws IOException {
        StringBuilder file = new StringBuilder(RouteBook.HEADER + "\n");
        for (int i = 0; i < RouteBook.MAX_AIRPORTS; i += 2) file.append("SAS%d,,,,%d-%d\n".formatted(i, i, i + 1));

        assertThat(read(RouteFiles.gzip(file.toString())).size()).isEqualTo(RouteBook.MAX_AIRPORTS / 2);
        file.append("SAS1,,,,0-X\n");
        assertThatThrownBy(() -> read(RouteFiles.gzip(file.toString())))
                .isInstanceOf(IOException.class).hasMessageContaining("too many airports");
    }
}
