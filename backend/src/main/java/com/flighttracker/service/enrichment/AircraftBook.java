package com.flighttracker.service.enrichment;

import tools.jackson.core.JacksonException;
import tools.jackson.core.JsonParser;
import tools.jackson.core.JsonToken;
import tools.jackson.core.ObjectReadContext;
import tools.jackson.core.StreamReadConstraints;
import tools.jackson.core.TokenStreamFactory;
import tools.jackson.core.json.JsonFactory;

import java.io.FilterInputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.zip.ZipEntry;
import java.util.zip.ZipInputStream;

/**
 * Registration and type of every aircraft in a Mictronics aircraft database
 * file, by its 24-bit address. Immutable: a new file makes a new book.
 *
 * <p>Held as flat arrays, like {@link RouteBook}: about 12 MB for the ~458,000
 * aircraft. Each {@code rows} element is an address above its 20-bit row
 * number, sorted, so a lookup is a binary search.
 */
final class AircraftBook {

    static final AircraftBook EMPTY = new AircraftBook(new long[0], new int[]{0}, new byte[0], new char[0], new Type[0], 0);

    static final String ENTRY = "aircrafts.json";

    private static final int ADDRESS_LENGTH = 6;
    private static final int ROW_BITS = 20;
    private static final int MAX_REGISTRATION_LENGTH = 20;
    // Each limit below is about twice what the real file needs.
    /** Aircraft; the real file has 458,000. */
    static final int MAX_ROWS = 920_000;
    /** Unpacked size of the whole file; the real one is about 27 MB. */
    static final long MAX_UNPACKED_BYTES = 54_000_000L;
    /** The real file's longest text has 255 characters. */
    static final int MAX_TEXT_LENGTH = 500;
    /** All registrations together; the real ones have 2.7 million characters. */
    static final int MAX_LETTERS = 5_400_000;
    /** Codes and names of all different types together; the real file's texts have 420,000 characters. */
    static final int MAX_TYPE_LETTERS = 850_000;

    /** Both may be null. */
    private record Type(String code, String name) {
    }

    private final long[] rows;
    private final int[] starts;             // row i's registration is letters[starts[i] .. starts[i + 1])
    private final byte[] letters;
    private final char[] typeOf;            // row i's index into types
    private final Type[] types;
    private final int skipped;

    private AircraftBook(long[] rows, int[] starts, byte[] letters, char[] typeOf, Type[] types, int skipped) {
        this.rows = rows;
        this.starts = starts;
        this.letters = letters;
        this.typeOf = typeOf;
        this.types = types;
        this.skipped = skipped;
    }

    int size() {
        return rows.length;
    }

    /** Entries that were not an address and a registration. */
    int skipped() {
        return skipped;
    }

    /** What the file says about this aircraft, without an operator; null when it is not in it. */
    AircraftInfo find(String icao24) {
        long address = address(icao24);
        if (address < 0) return null;
        int at = Arrays.binarySearch(rows, address << ROW_BITS);
        if (at < 0) at = -at - 1;
        if (at == rows.length || rows[at] >> ROW_BITS != address) return null;
        int row = (int) (rows[at] & ((1 << ROW_BITS) - 1));
        Type type = types[typeOf[row]];
        String registration = new String(letters, starts[row], starts[row + 1] - starts[row], StandardCharsets.ISO_8859_1);
        return new AircraftInfo(type.name(), registration, null, type.code());
    }

    /** Reads the zip file; throws when it is not one with the aircraft in it. */
    static AircraftBook read(InputStream zipped) throws IOException {
        try (ZipInputStream zip = new ZipInputStream(zipped)) {
            Limited unpacked = new Limited(zip);
            for (ZipEntry entry = zip.getNextEntry(); entry != null; entry = zip.getNextEntry()) {
                if (entry.getName().equals(ENTRY)) {
                    AircraftBook book = parse(unpacked);
                    unpacked.transferTo(OutputStream.nullOutputStream());    // the entry's checksum is compared at its end
                    return book;
                }
                unpacked.transferTo(OutputStream.nullOutputStream());
            }
        }
        throw new IOException("no " + ENTRY + " in the file");
    }

    // Half a million different names: remembering each, as Jackson does by default, would only fill the heap.
    private static final JsonFactory JSON = JsonFactory.builder()
            .disable(TokenStreamFactory.Feature.CANONICALIZE_PROPERTY_NAMES)
            .disable(TokenStreamFactory.Feature.INTERN_PROPERTY_NAMES)
            .streamReadConstraints(StreamReadConstraints.builder()
                    .maxStringLength(MAX_TEXT_LENGTH).maxNameLength(MAX_TEXT_LENGTH).build())
            .build();

    private static AircraftBook parse(InputStream json) throws IOException {
        Builder book = new Builder();
        try (JsonParser in = JSON.createParser(ObjectReadContext.empty(), json)) {
            if (in.nextToken() != JsonToken.START_OBJECT) throw new IOException(ENTRY + " is not a JSON object");
            for (String address = in.nextName(); address != null; address = in.nextName()) {
                if (in.nextToken() == JsonToken.START_OBJECT) {
                    book.add(address, in);
                } else {
                    in.skipChildren();
                    book.skipped++;
                }
            }
            if (in.currentToken() != JsonToken.END_OBJECT) throw new IOException(ENTRY + " ends too soon");
        } catch (JacksonException e) {
            if (e.getCause() instanceof IOException io) throw io;   // the stream's own trouble: cut short, too large
            throw new IOException(e.getOriginalMessage());
        }
        return book.build();
    }

    /** A 24-bit address, or -1 when it is not six hex digits. */
    private static long address(String icao24) {
        if (icao24 == null || icao24.length() != ADDRESS_LENGTH) return -1;
        long address = 0;
        for (int i = 0; i < ADDRESS_LENGTH; i++) {
            int digit = Character.digit(icao24.charAt(i), 16);
            if (digit < 0) return -1;
            address = address << 4 | digit;
        }
        return address;
    }

    /** Stops a small file from unpacking into an endless one. */
    private static final class Limited extends FilterInputStream {
        private long left = MAX_UNPACKED_BYTES;

        Limited(InputStream in) {
            super(in);
        }

        @Override
        public int read() throws IOException {
            byte[] one = new byte[1];
            return read(one, 0, 1) < 0 ? -1 : one[0] & 0xFF;
        }

        @Override
        public int read(byte[] b, int off, int len) throws IOException {
            int n = super.read(b, off, len);
            if (n > 0 && (left -= n) < 0) throw new IOException("aircraft file is too large");
            return n;
        }

        /** The zip stream is still needed after the JSON reader is done with its entry. */
        @Override
        public void close() {
        }
    }

    private static final class Builder {
        private long[] rows = new long[1 << 16];
        private int[] starts = new int[(1 << 16) + 1];
        private byte[] letters = new byte[1 << 19];
        private char[] typeOf = new char[1 << 16];
        private final List<Type> types = new ArrayList<>();
        private final Map<Type, Character> typeIndex = new HashMap<>();
        private int typeLetters;
        private int size;
        private int skipped;

        /** The parser stands on the entry's opening brace; it is left on the closing one. */
        void add(String icao24, JsonParser entry) throws IOException {
            String registration = null;
            String code = null;
            String longName = null;
            for (String field = entry.nextName(); field != null; field = entry.nextName()) {
                boolean text = entry.nextToken() == JsonToken.VALUE_STRING;
                switch (field) {
                    case "r" -> registration = text ? entry.getString().trim() : null;
                    case "t" -> code = text ? entry.getString().trim() : null;
                    case "d" -> longName = text ? entry.getString().trim() : null;
                    default -> { }
                }
                entry.skipChildren();
            }
            long address = address(icao24);
            if (address < 0 || !isRegistration(registration)) {
                skipped++;
                return;
            }
            if (size == MAX_ROWS) throw new IOException("aircraft file has too many rows");
            if (size == rows.length) {
                int room = Math.min(size * 2, MAX_ROWS);
                rows = Arrays.copyOf(rows, room);
                starts = Arrays.copyOf(starts, room + 1);
                typeOf = Arrays.copyOf(typeOf, room);
            }
            byte[] own = registration.getBytes(StandardCharsets.ISO_8859_1);
            int end = starts[size];
            if (end + own.length > MAX_LETTERS) throw new IOException("aircraft file has too much text in its registrations");
            if (end + own.length > letters.length) {
                letters = Arrays.copyOf(letters, Math.min(letters.length * 2, MAX_LETTERS));
            }
            System.arraycopy(own, 0, letters, end, own.length);
            typeOf[size] = indexOf(AircraftTypeNames.code(code), longName);
            rows[size] = address << ROW_BITS | size;
            starts[++size] = end + own.length;
        }

        private static boolean isRegistration(String text) {
            return text != null && !text.isEmpty() && text.length() <= MAX_REGISTRATION_LENGTH
                    && text.chars().allMatch(c -> c >= ' ' && c < 127);
        }

        private char indexOf(String code, String longName) throws IOException {
            Type type = new Type(code, AircraftTypeNames.shown(code, longName));
            Character known = typeIndex.get(type);
            if (known != null) return known;
            if (types.size() > Character.MAX_VALUE) throw new IOException("aircraft file has too many types");
            typeLetters += length(type.code()) + length(type.name());
            if (typeLetters > MAX_TYPE_LETTERS) throw new IOException("aircraft file has too much text in its types");
            char index = (char) types.size();
            types.add(type);
            typeIndex.put(type, index);
            return index;
        }

        private static int length(String text) {
            return text == null ? 0 : text.length();
        }

        AircraftBook build() {
            long[] sorted = Arrays.copyOf(rows, size);
            Arrays.sort(sorted);
            return new AircraftBook(sorted, Arrays.copyOf(starts, size + 1), Arrays.copyOf(letters, starts[size]),
                    Arrays.copyOf(typeOf, size), types.toArray(Type[]::new), skipped);
        }
    }
}
