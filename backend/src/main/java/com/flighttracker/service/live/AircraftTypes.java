package com.flighttracker.service.live;

import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Optional;
import java.util.function.Function;
import java.util.function.Predicate;
import java.util.regex.MatchResult;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * Aircraft types the way people write them ("A380", "747", "Dreamliner", "737 MAX", "B77W"),
 * matched against the model names we hold ("Boeing 787-9 Dreamliner", "Airbus A320 251N").
 */
final class AircraftTypes {

    private static final Map<String, String> NICKNAMES = Map.of(
            "DREAMLINER", "787",
            "JUMBO", "747", "JUMBOJET", "747",
            "SUPERJUMBO", "A380",
            "TRIPLESEVEN", "777");

    /** A name in the search text (letters and digits only) and the pattern of the model names it means. */
    private record Rule(Pattern name, Function<MatchResult, String> model) {
        Rule(String name, Function<MatchResult, String> model) {
            this(Pattern.compile(name), model);
        }
    }

    private static final String NEO = " ?(?:NEO|\\d\\d\\dN)";

    /** The first that matches the whole text counts. */
    private static final List<Rule> RULES = List.of(
            new Rule("A(319|320|321)NEO", m -> "A" + m.group(1) + NEO),
            new Rule("A(19|20|21)N", m -> "A3" + m.group(1) + NEO),
            new Rule("A330NEO", m -> "A330 ?(?:NEO|[89]\\d\\d)"),
            new Rule("A35K", m -> "A350 ?10"),
            new Rule("A3([3458])([2-9])", m -> "A3" + m.group(1) + "0 ?" + m.group(2)),
            new Rule("A220|CSERIES", m -> "(?:A220|BD ?500)"),
            new Rule("BCS([13])", m -> "(?:A220 ?" + m.group(1) + "|BD ?500 ?1A1" + ("1".equals(m.group(1)) ? "0" : "1") + ")"),
            new Rule("B?737MAX|MAX", m -> "737 ?(?:\\d+ ?)?(?:MAX|8200)"),
            new Rule("B?737MAX(7|8|9|10)|B3([789])M|MAX(7|8|9|10)", m -> maxOf(firstGroup(m))),
            // "737 86N": a customer's two characters after the variant; "737 8200" is a MAX. B737 is any 737.
            new Rule("B73([1-689])", m -> "737 ?" + m.group(1) + "\\w\\w(?:ER|\\b)"),
            new Rule("B77W", m -> "777 ?3.*ER"),
            new Rule("B77L", m -> "777 ?(?:2\\w*LR|F)"),
            new Rule("B78X", m -> "787 ?10"),
            new Rule("B7([0-8])([1-689])", m -> "7" + m.group(1) + "7 ?" + m.group(2)),
            new Rule("(?:E|ERJ|EMB)(1[3479][05])", m -> embraer(m.group(1))),
            new Rule("E7[05][LSW]?", m -> embraer(m.group().startsWith("E70") ? "170" : "175")),
            new Rule("DASH8|DHC8|DH8[A-D]", m -> "(?:DASH|DHC) ?8"),
            new Rule("Q400|DASH8Q?400", m -> "(?:Q ?400|(?:DASH|DHC) ?8 ?Q?4)"),
            new Rule("AT(?:R?72|7[2-6])", m -> "ATR ?72"),
            new Rule("AT(?:R?42|4[2-6])", m -> "ATR ?42"),
            // A bare number is a type only when it names one: 747, 320, 220. "200" is a variant of half of them.
            new Rule("B?(7[0-8]7\\w*)", m -> spaced(m.group(1))),
            new Rule("220|3[1-8]0|318|319|321", m -> "A?" + m.group()));

    private static final Pattern MAKER_IN_FRONT = Pattern.compile("^(?:AIRBUS|BOEING|EMBRAER)(?=\\w*\\d|DREAMLINER|JUMBO|SUPERJUMBO)");
    private static final Pattern NOT_ALPHANUMERIC = Pattern.compile("[^A-Z0-9]+");

    private AircraftTypes() {
    }

    /** Tells the model names the text means; empty when the text cannot name a type. */
    static Optional<Predicate<String>> matching(String text) {
        String all = compact(text);
        String name = MAKER_IN_FRONT.matcher(all).replaceFirst("");
        // "Embraer 190" is E190; "Boeing 737" and "Airbus A320" say it all without the maker.
        if (all.startsWith("EMBRAER") && name.matches("\\d+")) name = "E" + name;
        name = NICKNAMES.getOrDefault(name, name);
        if (name.length() < 3) return Optional.empty();
        return modelPattern(name).map(model -> {
            Pattern p = Pattern.compile("(?<![A-Z0-9])" + model);
            return m -> p.matcher(words(m)).find();
        });
    }

    private static Optional<String> modelPattern(String name) {
        for (Rule rule : RULES) {
            Matcher m = rule.name().matcher(name);
            if (m.matches()) return Optional.of(rule.model().apply(m));
        }
        return name.chars().allMatch(Character::isDigit) ? Optional.empty() : Optional.of(spaced(name));
    }

    private static String maxOf(String variant) {
        String ryanair = "8".equals(variant) ? "|8200" : "";
        return "737 ?(?:MAX ?" + variant + "|" + variant + " ?MAX" + ryanair + ")";
    }

    private static String firstGroup(MatchResult m) {
        for (int i = 1; i <= m.groupCount(); i++) {
            if (m.group(i) != null) return m.group(i);
        }
        return "";
    }

    /** "ERJ 190 100", "ERJ190-100", "EMB-190", "E190", "Embraer 190"; the E175 and E195 are also variants 200 of the 170 and 190. */
    private static String embraer(String number) {
        String maker = "(?:ERJ|EMB|EMBRAER|E) ?";
        String own = maker + number;
        return switch (number) {
            case "175" -> "(?:" + own + "|" + maker + "170 ?2)";
            case "195" -> "(?:" + own + "|" + maker + "190 ?[24])";
            default -> own;
        };
    }

    /** The text with an optional space between any two characters: "A380861" is in "A380 861". */
    private static String spaced(String name) {
        return String.join(" ?", name.split(""));
    }

    /** Letters and digits only, in upper case. */
    static String compact(String text) {
        return NOT_ALPHANUMERIC.matcher(text.toUpperCase(Locale.ROOT)).replaceAll("");
    }

    private static String words(String model) {
        return NOT_ALPHANUMERIC.matcher(model.toUpperCase(Locale.ROOT)).replaceAll(" ");
    }
}
