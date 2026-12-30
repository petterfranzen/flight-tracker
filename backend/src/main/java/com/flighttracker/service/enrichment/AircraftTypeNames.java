package com.flighttracker.service.enrichment;

import java.io.BufferedReader;
import java.io.IOException;
import java.io.InputStreamReader;
import java.io.UncheckedIOException;
import java.nio.charset.StandardCharsets;
import java.util.HashMap;
import java.util.Map;
import java.util.regex.Pattern;

/**
 * The name people read for an aircraft type: our own name for its code
 * (aircraft-type-names.tsv), so the same type always reads the same. The
 * aircraft file's longer name is written in many ways ("Boeing 737-8AS",
 * "737-823", "172M"), so it is used only for a code we have no name for, and
 * only when it names the maker; after that the code itself.
 */
final class AircraftTypeNames {

    private static final Pattern CODE = Pattern.compile("[A-Z0-9]{2,4}");
    /** ICAO's code for "no code of its own". */
    private static final String NO_CODE = "ZZZZ";
    /** A capitalised word first: the maker. Then plain text without the marks of a broken or doubtful entry. */
    private static final Pattern WITH_MAKER = Pattern.compile("(?!.*--)\\p{Lu}[\\p{L}&]*\\p{Ll}[\\p{L}&-]* [\\p{L}0-9 .&()'-]{2,40}");

    private static final Map<String, String> OWN = load();

    private AircraftTypeNames() {
    }

    /** The code as it is used here; null when the file gives none. */
    static String code(String code) {
        return code == null || !CODE.matcher(code).matches() || code.equals(NO_CODE) ? null : code;
    }

    /** The name to show; null when nothing is known. {@code code} is from {@link #code}; either may be null. */
    static String shown(String code, String longName) {
        String own = code == null ? null : OWN.get(code);
        if (own != null) return own;
        return longName != null && WITH_MAKER.matcher(longName).matches() ? longName : code;
    }

    static Map<String, String> all() {
        return OWN;
    }

    private static Map<String, String> load() {
        Map<String, String> names = new HashMap<>();
        try (BufferedReader in = new BufferedReader(new InputStreamReader(
                AircraftTypeNames.class.getResourceAsStream("/aircraft-type-names.tsv"), StandardCharsets.UTF_8))) {
            for (String line = in.readLine(); line != null; line = in.readLine()) {
                if (line.isBlank() || line.startsWith("#")) continue;
                String[] f = line.split("\t");
                if (names.put(f[0], f[1]) != null) {
                    throw new IllegalStateException(f[0] + " is twice in aircraft-type-names.tsv");
                }
            }
        } catch (IOException e) {
            throw new UncheckedIOException(e);
        }
        return Map.copyOf(names);
    }
}
