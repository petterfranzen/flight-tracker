package com.flighttracker.repository;

import org.springframework.core.io.ClassPathResource;

import java.io.IOException;
import java.io.UncheckedIOException;
import java.nio.charset.StandardCharsets;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Optional;
import java.util.Set;
import java.util.function.Function;
import java.util.regex.Matcher;
import java.util.regex.Pattern;
import java.util.stream.Collectors;

/**
 * The project's own short list of airlines, airlines.tsv: the ICAO code a callsign starts with, the
 * IATA code a flight number starts with, and the names people use, {@code |} between them. An IATA
 * code can stand on several lines ("BA" is also flown as SHT and CFE); the first is the main one.
 */
public final class Airlines {

    private static final Pattern AIRLINE_CALLSIGN = Pattern.compile("([A-Z]{3})\\d.*");

    private record Airline(String icao, String iata, List<String> names) { }

    private static final List<Airline> ALL = load();
    private static final Map<String, Airline> BY_ICAO =
            ALL.stream().collect(Collectors.toUnmodifiableMap(Airline::icao, Function.identity()));

    private Airlines() {
    }

    /** The ICAO code of the airline's main callsigns: "BA" is BAW. */
    public static Optional<String> icaoOf(String iataCode) {
        return ALL.stream().filter(a -> a.iata().equals(iataCode)).map(Airline::icao).findFirst();
    }

    /** Every ICAO code the airline's flight numbers are flown under: "BA" is BAW, SHT, CFE and EFW. */
    public static Set<String> icaoCodesOf(String iataCode) {
        return ALL.stream().filter(a -> a.iata().equals(iataCode)).map(Airline::icao).collect(Collectors.toUnmodifiableSet());
    }

    /** ICAO codes of the airlines with a name that {@link #hasWords has} the text. */
    public static Set<String> icaoCodesNamed(String text) {
        return ALL.stream().filter(a -> a.names().stream().anyMatch(name -> hasWords(name, text)))
                .map(Airline::icao).collect(Collectors.toUnmodifiableSet());
    }

    /** The airline's name, by the ICAO code its callsigns start with. */
    public static Optional<String> nameOf(String icaoCode) {
        return Optional.ofNullable(BY_ICAO.get(icaoCode)).map(a -> a.names().getFirst());
    }

    /** The ICAO airline code the callsign starts with; a registration flown as a callsign has none. */
    public static Optional<String> codeIn(String callsign) {
        Matcher m = AIRLINE_CALLSIGN.matcher(callsign);
        return m.matches() ? Optional.of(m.group(1)) : Optional.empty();
    }

    /**
     * Who flies the aircraft, as search and the panel both show it: the airline whose callsign it
     * uses, else the registered operator, which is often a lessor or a parent company.
     */
    public static String operatorOf(String callsign, String registered) {
        return codeIn(callsign == null ? "" : callsign.trim()).flatMap(Airlines::nameOf).orElse(registered);
    }

    /** Whether the text is in the name from the start of a word, ignoring case and accents: "air l" is in "Delta Air Lines". */
    public static boolean hasWords(String name, String text) {
        return (" " + AirportOtherNames.plainLetters(name)).contains(" " + AirportOtherNames.plainLetters(text.trim()));
    }

    private static List<Airline> load() {
        try {
            return new ClassPathResource("airlines.tsv").getContentAsString(StandardCharsets.UTF_8)
                    .lines().skip(1).map(line -> line.split("\t"))
                    .map(f -> new Airline(f[0].toUpperCase(Locale.ROOT), f[1], List.of(f[2].split("\\|"))))
                    .toList();
        } catch (IOException e) {
            throw new UncheckedIOException(e);
        }
    }
}
