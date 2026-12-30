package com.flighttracker.service.enrichment;

import com.flighttracker.service.live.AircraftTypes;

import java.io.BufferedReader;
import java.io.IOException;
import java.io.InputStreamReader;
import java.io.UncheckedIOException;
import java.nio.charset.StandardCharsets;
import java.util.HashMap;
import java.util.Map;
import java.util.function.Predicate;
import java.util.regex.Pattern;

/**
 * The name people read for an aircraft type. The aircraft file has a longer
 * name for most aircraft, but written in many ways ("Boeing 737-8AS",
 * "737-823", "172M") and sometimes of another type than its code. It is shown
 * when it names the maker and agrees with the code; otherwise our own name for
 * the code (aircraft-type-names.tsv), and for a code without one, the code.
 */
final class AircraftTypeNames {

    /** A code's own name, its maker with the space after it, and the test for other names of the same type. */
    private record Own(String name, String maker, Predicate<String> sameType) {
    }

    private static final Pattern CODE = Pattern.compile("[A-Z0-9]{2,4}");
    /** ICAO's code for "no code of its own". */
    private static final String NO_CODE = "ZZZZ";
    /** A capitalised word first: the maker. Then plain text without the marks of a broken or doubtful entry. */
    private static final Pattern WITH_MAKER = Pattern.compile("(?!.*--)\\p{Lu}[\\p{L}&]*\\p{Ll}[\\p{L}&-]* [\\p{L}0-9 .&()'-]{2,40}");
    /** A name this much longer than our own says something else as well. */
    private static final int MAX_EXTRA_LENGTH = 8;

    private static final Map<String, Own> OWN = load();

    private AircraftTypeNames() {
    }

    /** The code as it is used here; null when the file gives none. */
    static String code(String code) {
        return code == null || !CODE.matcher(code).matches() || code.equals(NO_CODE) ? null : code;
    }

    /** The name to show; null when nothing is known. {@code code} is from {@link #code}; either may be null. */
    static String shown(String code, String longName) {
        boolean hasMaker = longName != null && WITH_MAKER.matcher(longName).matches();
        Own own = code == null ? null : OWN.get(code);
        if (own == null) return hasMaker ? longName : code;
        boolean agrees = hasMaker && longName.startsWith(own.maker())
                && longName.length() <= own.name().length() + MAX_EXTRA_LENGTH
                && own.sameType().test(longName);
        return agrees ? longName : own.name();
    }

    static Map<String, String> all() {
        Map<String, String> names = new HashMap<>();
        OWN.forEach((code, own) -> names.put(code, own.name()));
        return names;
    }

    private static Map<String, Own> load() {
        Map<String, Own> names = new HashMap<>();
        try (BufferedReader in = new BufferedReader(new InputStreamReader(
                AircraftTypeNames.class.getResourceAsStream("/aircraft-type-names.tsv"), StandardCharsets.UTF_8))) {
            for (String line = in.readLine(); line != null; line = in.readLine()) {
                if (line.isBlank() || line.startsWith("#")) continue;
                String[] f = line.split("\t");
                String maker = f[1].substring(0, f[1].indexOf(' ') + 1);
                // A name of one word, like "Glider", has no maker to compare with.
                Predicate<String> sameType = maker.isEmpty() ? name -> false : AircraftTypes.matching(f[1]).orElse(name -> false);
                if (names.put(f[0], new Own(f[1], maker, sameType)) != null) {
                    throw new IllegalStateException(f[0] + " is twice in aircraft-type-names.tsv");
                }
            }
        } catch (IOException e) {
            throw new UncheckedIOException(e);
        }
        return names;
    }
}
