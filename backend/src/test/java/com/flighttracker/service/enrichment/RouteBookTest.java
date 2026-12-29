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
}
