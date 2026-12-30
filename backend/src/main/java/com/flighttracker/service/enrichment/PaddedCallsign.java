package com.flighttracker.service.enrichment;

import java.util.regex.Pattern;

/**
 * Some airlines pad the flight number in their callsign with zeros: Iberia
 * sends IBE0265 for its flight 265 and IBE05SA for IBE5SA, where the routes
 * file and most people leave the zeros out.
 */
public final class PaddedCallsign {

    /**
     * A three-letter airline code, zeros, then a number that may end in
     * letters. Not zeros alone, or zeros with only letters after them.
     */
    private static final Pattern PADDED = Pattern.compile("^([A-Z]{3})0+([1-9][0-9]*[A-Z]*)$");

    private PaddedCallsign() { }

    /** The callsign without the zeros, or as it is when it has none that only pad the number. */
    public static String unpadded(String callsign) {
        return PADDED.matcher(callsign).replaceFirst("$1$2");
    }

    /** Whether two callsigns, trimmed and in upper case, name one flight: equal, or equal without such zeros. */
    public static boolean sameFlight(String a, String b) {
        return a.equals(b) || a.regionMatches(0, b, 0, 3) && unpadded(a).equals(unpadded(b));
    }
}
