package com.flighttracker.service.enrichment;

import java.io.BufferedReader;
import java.io.IOException;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.io.Reader;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.zip.GZIPInputStream;

/**
 * Every callsign in a VRS standing-data routes file and the airports it
 * calls at, in order (ICAO codes; two for a direct flight, more with stops).
 * Immutable: a new file makes a new book.
 *
 * <p>Held as three flat arrays rather than a map: about 10 MB for the ~630,000
 * callsigns, where a map of strings would take a good part of the 512 MB heap.
 * Each {@code rows} element is a callsign packed into 42 bits (base 37) above
 * its 21-bit row number, sorted, so a lookup is a binary search.
 */
final class RouteBook {

    static final RouteBook EMPTY = new RouteBook(new long[0], new int[]{0}, new char[0], new String[0], 0);

    static final String HEADER = "Callsign,Code,Number,AirlineCode,AirportCodes";

    private static final int CALLSIGN_COLUMN = 0;
    private static final int AIRPORTS_COLUMN = 4;
    private static final int COLUMNS = 5;
    private static final int MAX_CALLSIGN_LENGTH = 8;
    private static final int ROW_BITS = 21;
    // Each limit is about twice what the real file needs.
    /** Callsigns; the real file has 633,000. */
    static final int MAX_ROWS = 1_300_000;
    /** Unpacked size; the real file has 19 million characters. */
    static final long MAX_CHARS = 40_000_000L;
    /** The real file's longest line has 80 characters. */
    static final int MAX_LINE_LENGTH = 160;
    /** Airports on all lines together; the real file has 1.3 million. */
    static final int MAX_CALLS = 2_600_000;
    /** Different airports; the real file has 3,846. */
    static final int MAX_AIRPORTS = 8_000;

    private final long[] rows;
    private final int[] starts;       // row i's airports are calls[starts[i] .. starts[i + 1])
    private final char[] calls;       // indexes into codes
    private final String[] codes;
    private final int skipped;

    private RouteBook(long[] rows, int[] starts, char[] calls, String[] codes, int skipped) {
        this.rows = rows;
        this.starts = starts;
        this.calls = calls;
        this.codes = codes;
        this.skipped = skipped;
    }

    int size() {
        return rows.length;
    }

    /** Lines that were not a callsign and at least two airports. */
    int skipped() {
        return skipped;
    }

    /**
     * The airports this callsign calls at, in order; empty when it is not in
     * the book. Some airlines pad the flight number with zeros (KAL0082) where
     * the file has none (KAL82), so a number not found is looked up without.
     */
    List<String> airports(String callsign) {
        int row = row(callsign);
        if (row < 0 && callsign != null) row = row(PaddedCallsign.unpadded(callsign));
        if (row < 0) return List.of();
        List<String> airports = new ArrayList<>(starts[row + 1] - starts[row]);
        for (int i = starts[row]; i < starts[row + 1]; i++) airports.add(codes[calls[i]]);
        return airports;
    }

    /** The callsign's row in the file, or -1. */
    private int row(String callsign) {
        long key = pack(callsign);
        if (key < 0) return -1;
        int at = Arrays.binarySearch(rows, key << ROW_BITS);
        if (at < 0) at = -at - 1;
        return at == rows.length || rows[at] >> ROW_BITS != key ? -1 : (int) (rows[at] & ((1 << ROW_BITS) - 1));
    }

    /** Reads a gzipped routes.csv; throws when it is not one. */
    static RouteBook read(InputStream gzipped) throws IOException {
        Builder book = new Builder();
        try (BufferedReader in = new BufferedReader(
                new InputStreamReader(new GZIPInputStream(gzipped, 1 << 16), StandardCharsets.UTF_8))) {
            StringBuilder buffer = new StringBuilder(MAX_LINE_LENGTH);
            String header = readLine(in, buffer);
            if (header == null || !HEADER.equals(header.replace("\uFEFF", "").trim())) {
                throw new IOException("not a VRS routes file: unexpected header");
            }
            long chars = 0;
            for (String line = readLine(in, buffer); line != null; line = readLine(in, buffer)) {
                chars += line.length() + 1;
                if (chars > MAX_CHARS) throw new IOException("routes file is too large");
                if (!line.isBlank()) book.add(line);
            }
        }
        return book.build();
    }

    /** The next line without its line break, or null at the end. BufferedReader's own has no limit on the length. */
    private static String readLine(Reader in, StringBuilder buffer) throws IOException {
        buffer.setLength(0);
        int c = in.read();
        if (c < 0) return null;
        for (; c >= 0 && c != '\n'; c = in.read()) {
            if (buffer.length() == MAX_LINE_LENGTH) throw new IOException("routes file has too long a line");
            buffer.append((char) c);
        }
        int length = buffer.length();
        if (length > 0 && buffer.charAt(length - 1) == '\r') buffer.setLength(length - 1);
        return buffer.toString();
    }

    /** A callsign as a base-37 number, or -1 when it is not 1 to 8 letters and digits. */
    private static long pack(String callsign) {
        if (callsign == null || callsign.isEmpty() || callsign.length() > MAX_CALLSIGN_LENGTH) return -1;
        long packed = 0;
        for (int i = 0; i < callsign.length(); i++) {
            char c = callsign.charAt(i);
            int digit;
            if (c >= '0' && c <= '9') digit = c - '0' + 1;
            else if (c >= 'A' && c <= 'Z') digit = c - 'A' + 11;
            else return -1;
            packed = packed * 37 + digit;
        }
        return packed;
    }

    private static final class Builder {
        private long[] rows = new long[1 << 16];
        private int[] starts = new int[(1 << 16) + 1];
        private char[] calls = new char[1 << 17];
        private final Map<String, Integer> codeIndex = new HashMap<>();
        private int size;
        private int skipped;

        void add(String line) throws IOException {
            String[] f = line.split(",", -1);
            long key = f.length == COLUMNS ? pack(f[CALLSIGN_COLUMN]) : -1;
            String[] airports = key < 0 ? new String[0] : f[AIRPORTS_COLUMN].split("-");
            if (airports.length < 2) {
                skipped++;
                return;
            }
            if (size == MAX_ROWS) throw new IOException("routes file has too many rows");
            if (size == rows.length) {
                int room = Math.min(size * 2, MAX_ROWS);
                rows = Arrays.copyOf(rows, room);
                starts = Arrays.copyOf(starts, room + 1);
            }
            int end = starts[size];
            if (end + airports.length > MAX_CALLS) throw new IOException("routes file has too many calls");
            if (end + airports.length > calls.length) {
                calls = Arrays.copyOf(calls, Math.min(calls.length * 2, MAX_CALLS));
            }
            for (String code : airports) calls[end++] = indexOf(code);
            rows[size] = key << ROW_BITS | size;
            starts[++size] = end;
        }

        private char indexOf(String code) throws IOException {
            Integer known = codeIndex.putIfAbsent(code, codeIndex.size());
            if (known != null) return (char) known.intValue();
            if (codeIndex.size() > MAX_AIRPORTS) throw new IOException("routes file has too many airports");
            return (char) (codeIndex.size() - 1);
        }

        RouteBook build() {
            long[] sorted = Arrays.copyOf(rows, size);
            Arrays.sort(sorted);
            String[] codes = new String[codeIndex.size()];
            codeIndex.forEach((code, i) -> codes[i] = code);
            return new RouteBook(sorted, Arrays.copyOf(starts, size + 1), Arrays.copyOf(calls, starts[size]), codes, skipped);
        }
    }
}
