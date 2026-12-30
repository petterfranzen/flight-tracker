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
public final class AircraftTypes {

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

    /**
     * The rest of a variant number. The models carry the customer's code in place of the two zeros
     * people write: a "737-800" is "737 8JP", a "777-300ER" is "777 31HER". The "00" may be half typed.
     */
    private static final String CUSTOMER = "[A-Z0-9]{2}";
    /** What may follow it: "ER", "F", or a conversion, as in "767 304ERBDSF". */
    private static final String REST = "[A-Z]{0,6}(?![A-Z0-9])";

    /** The first that matches the whole text counts. */
    private static final List<Rule> RULES = List.of(
            new Rule("A(319|320|321)NEO", m -> "A" + m.group(1) + NEO),
            new Rule("A(19|20|21)N", m -> "A3" + m.group(1) + NEO),
            new Rule("A330NEO", m -> "A330 ?(?:NEO|[89]\\d\\d)"),
            new Rule("A35K|A35010(?:00?)?", m -> "A350 ?10"),
            new Rule("A300600[A-Z]*|A306", m -> "A300 ?(?:[BCF]\\d ?)?6"),
            new Rule("A220([13])00?|CS([13])00?", m -> bd500(firstGroup(m))),
            new Rule("A3([1-8]\\d)([1-9])00?([A-Z]*)", m -> airbus("A3" + m.group(1), m.group(2), m.group(3))),
            new Rule("A3([3458])([2-9])", m -> "A3" + m.group(1) + "0 ?" + m.group(2)),
            new Rule("A220|CSERIES", m -> "(?:A220|BD ?500)"),
            new Rule("BCS([13])", m -> bd500(m.group(1))),
            new Rule("B?737MAX|MAX", m -> "737 ?(?:(?:\\d+ ?)?(?:MAX|8200)|(?:[789]|10)(?![A-Z0-9]))"),
            new Rule("B?737(?:MAX)?8200|MAX8200", m -> "737 ?(?:MAX ?)?8 ?200"),
            // The MAX's own name: a "737-8" is a MAX 8, and only the "737-800" is the generation before it.
            new Rule("B?737(7|8|9|10)", m -> maxOf(m.group(1))),
            new Rule("B?737MAX(7|8|9|10)|B3([789])M|MAX(7|8|9|10)", m -> maxOf(firstGroup(m))),
            new Rule("B?737NG", m -> "737 ?[6-9]\\w\\w(?:ER|\\b)"),
            // "737 86N": a customer's two characters after the variant; "737 8200" is a MAX. B737 is any 737.
            new Rule("B73([1-689])", m -> "737 ?" + m.group(1) + "\\w\\w(?:ER|\\b)"),
            new Rule("B?777200?F", m -> "777 ?(?:F|2" + CUSTOMER + "F)"),
            new Rule("B?7478(?:00?)?F", m -> "747 ?8(?:" + CUSTOMER + ")?F"),
            new Rule("B?7478(?:00?)?I", m -> "747 ?8(?:I|" + CUSTOMER + ")?(?![A-Z0-9])"),
            new Rule("B?747800?", m -> "747 ?8"),
            new Rule("B?787(?:([89])00?|(10)00?)", m -> "787 ?" + firstGroup(m)),
            new Rule("B?(7[0-7]7)([1-9])00?([A-Z]*)", m -> boeing(m.group(1), m.group(2), m.group(3))),
            new Rule("B77W", m -> "777 ?3.*ER"),
            new Rule("B77L", m -> "777 ?(?:2\\w*LR|F)"),
            new Rule("B78X", m -> "787 ?10"),
            new Rule("B7([0-8])([1-689])", m -> "7" + m.group(1) + "7 ?" + m.group(2)),
            new Rule("(?:E|ERJ|EMB)19([05])E2", m -> "(?:ERJ|EMB|EMBRAER|E) ?19(?:0 ?" + ("0".equals(m.group(1)) ? "3" : "4") + "00|" + m.group(1) + " ?E2)"),
            new Rule("CRJ(1000|[1279]00)(?:ER|LR)?", m -> crj(m.group(1))),
            new Rule("(?:E|ERJ|EMB)(1[3479][05])", m -> embraer(m.group(1))),
            new Rule("E7[05][LSW]?", m -> embraer(m.group().startsWith("E70") ? "170" : "175")),
            new Rule("DASH8|DHC8|DH8[A-D]", m -> "(?:DASH|DHC) ?8"),
            new Rule("Q400|(?:DASH|DHC)8Q?400", m -> "(?:Q ?400|(?:DASH|DHC) ?8 ?Q?4)"),
            new Rule("ATR72([56])00", m -> "ATR ?72 ?(?:" + m.group(1) + "00|212A)"), // both were certified as the 212A
            new Rule("AT(?:R?72|7[2-6])", m -> "ATR ?72"),
            new Rule("AT(?:R?42|4[2-6])", m -> "ATR ?42"),
            // A bare number is a type only when it names one: 747, 320, 220. "200" is a variant of half of them.
            new Rule("B?(7[0-8]7\\w*)", m -> spaced(m.group(1))),
            new Rule("220|3[1-8]0|318|319|321", m -> "A?" + m.group()));

    private static final Pattern MAKER_IN_FRONT = Pattern.compile("^(?:AIRBUS|BOEING|EMBRAER)(?=\\w*\\d|DREAMLINER|JUMBO|SUPERJUMBO)");
    /** adsbdb writes the generation into the family: "737NG 8AS/W". The variant after it says as much. */
    private static final Pattern NEXT_GENERATION = Pattern.compile("(?<=\\b737) ?NG(?= \\d)");
    private static final Pattern NOT_ALPHANUMERIC = Pattern.compile("[^A-Z0-9]+");

    private AircraftTypes() {
    }

    /** Tells the model names the text means; empty when the text cannot name a type. */
    public static Optional<Predicate<String>> matching(String text) {
        String all = compact(text);
        String name = MAKER_IN_FRONT.matcher(all).replaceFirst("");
        // "Embraer 190" is E190; "Boeing 737" and "Airbus A320" say it all without the maker.
        if (all.startsWith("EMBRAER") && name.matches("\\d+")) name = "E" + name;
        name = NICKNAMES.getOrDefault(name, name);
        if (name.length() < 3) return Optional.empty();
        return modelPattern(name).map(model -> {
            Pattern p = Pattern.compile("(?<![A-Z0-9])" + model);
            // A name typed as the app shows it, with or without its maker, always finds itself.
            Pattern asShown = Pattern.compile("(?<![A-Z0-9])" + spaced(all) + " ?$");
            return m -> asShown.matcher(plainWords(m)).find() || p.matcher(words(m)).find();
        });
    }

    private static Optional<String> modelPattern(String name) {
        for (Rule rule : RULES) {
            Matcher m = rule.name().matcher(name);
            if (m.matches()) return Optional.of(rule.model().apply(m));
        }
        return name.chars().allMatch(Character::isDigit) ? Optional.empty() : Optional.of(spaced(name));
    }

    /** "A380-800" is "A380 861"; an "A320-200" is "A320 232", and with the neo's engines "A320 251N". */
    private static String airbus(String family, String variant, String suffix) {
        String model = family + " ?" + variant;
        return switch (suffix) {
            case "" -> model + "\\d\\d(?![0-9N])";
            // An A330-900 is a neo by its number, an A320-200 by its N.
            case "NEO", "N" -> family.equals("A330") ? model : model + "(?:\\d\\dN| ?00 ?NEO)";
            default -> model + "\\d\\d ?" + suffix;
        };
    }

    /** "737-800" is "737 8JP", "777-300ER" is "777 31HER"; "737 8200" and "737 8 MAX" are neither. */
    private static String boeing(String family, String variant, String suffix) {
        return family + " ?" + variant + "(?!MAX)" + CUSTOMER + (suffix.isEmpty() ? REST : " ?[A-Z]{0,3} ?" + suffix);
    }

    private static String bd500(String variant) {
        return "(?:A220 ?" + variant + "|BD ?500 ?1A1" + ("1".equals(variant) ? "0" : "1") + ")";
    }

    private static String crj(String variant) {
        String certified = switch (variant) {
            case "700" -> "2C1";
            case "900" -> "2D";
            case "1000" -> "2E";
            default -> "2B19";
        };
        return "(?:C?RJ ?" + variant + "|CL ?600 ?" + certified + ")";
    }

    private static String maxOf(String variant) {
        String ryanair = "8".equals(variant) ? "|8200" : "";
        return "737 ?(?:MAX ?" + variant + "|" + variant + "(?: ?MAX|(?![A-Z0-9]))" + ryanair + ")";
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
        return NEXT_GENERATION.matcher(plainWords(model)).replaceAll("");
    }

    private static String plainWords(String model) {
        return NOT_ALPHANUMERIC.matcher(model.toUpperCase(Locale.ROOT)).replaceAll(" ");
    }
}
