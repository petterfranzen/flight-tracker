package com.flighttracker.repository;

import org.springframework.core.io.ClassPathResource;

import java.io.IOException;
import java.io.UncheckedIOException;
import java.nio.charset.StandardCharsets;
import java.text.Normalizer;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.function.Predicate;
import java.util.regex.Pattern;
import java.util.stream.Collectors;

/**
 * Names people use for an airport's city or region that the {@code airport} table does not hold
 * ("Gothenburg", "München", "Bali"): the project's own short list, airport-other-names.tsv. One
 * airport a line, its ICAO code, a tab, and its other names with {@code |} between them.
 */
public final class AirportOtherNames {

    private static final Pattern ACCENTS = Pattern.compile("\\p{M}+");
    private static final Map<String, List<String>> BY_ICAO = load();

    private AirportOtherNames() {
    }

    /** The airport's other names, empty for most. */
    public static List<String> of(String icaoCode) {
        return BY_ICAO.getOrDefault(icaoCode, List.of());
    }

    /**
     * ICAO codes of the airports with another name that is the text. The whole name: one word of it
     * can be another place ("Porto Rico", "Alma-Ata").
     */
    static Set<String> icaoCodesNamed(String text) {
        return icaoCodesWhere(name -> name.length() == text.length() && contains(name, text)
                || plainLetters(name).equals(text.toLowerCase(Locale.ROOT)));
    }

    /** ICAO codes of the airports with another name containing the text, as {@link #contains} has it. */
    static Set<String> icaoCodesNamedLike(String text) {
        return icaoCodesWhere(name -> contains(name, text));
    }

    private static Set<String> icaoCodesWhere(Predicate<String> matches) {
        return BY_ICAO.entrySet().stream().filter(e -> e.getValue().stream().anyMatch(matches))
                .map(Map.Entry::getKey).collect(Collectors.toSet());
    }

    /**
     * Whether the name contains the text, ignoring case. Text in plain letters also matches accented
     * ones ("malmo" is Malmö); an accent that was typed is meant.
     */
    static boolean contains(String name, String text) {
        String lower = text.toLowerCase(Locale.ROOT);
        return name.toLowerCase(Locale.ROOT).contains(lower) || plainLetters(name).contains(lower);
    }

    /** The name in lower case without accents. */
    public static String plainLetters(String name) {
        String lower = name.toLowerCase(Locale.ROOT);
        return ACCENTS.matcher(Normalizer.normalize(lower, Normalizer.Form.NFD)).replaceAll("")
                .replace("ø", "o").replace("æ", "ae").replace("œ", "oe").replace("ß", "ss")
                .replace("ł", "l").replace("đ", "d").replace("ı", "i");
    }

    private static Map<String, List<String>> load() {
        try {
            return new ClassPathResource("airport-other-names.tsv").getContentAsString(StandardCharsets.UTF_8)
                    .lines().skip(1).map(line -> line.split("\t"))
                    .collect(Collectors.toUnmodifiableMap(f -> f[0], f -> List.of(f[1].split("\\|"))));
        } catch (IOException e) {
            throw new UncheckedIOException(e);
        }
    }
}
