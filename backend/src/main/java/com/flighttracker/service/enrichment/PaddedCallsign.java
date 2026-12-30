package com.flighttracker.service.enrichment;

import java.util.regex.Pattern;

/**
 * Some airlines pad the flight number in their callsign with zeros: Iberia
 * sends IBE0265 for its flight 265, where the routes file and most people say
 * IBE265.
 */
public final class PaddedCallsign {

    /**
     * A three-letter airline code, zeros, then digits only. Not with letters
     * at the end, as AAA05B and AAA5B are two callsigns, and not zeros alone.
     */
    private static final Pattern PADDED = Pattern.compile("^([A-Z]{3})0+([1-9][0-9]*)$");

    private PaddedCallsign() { }

    /** The callsign without the zeros, or as it is when it has none that only pad the number. */
    public static String unpadded(String callsign) {
        return PADDED.matcher(callsign).replaceFirst("$1$2");
    }
}
