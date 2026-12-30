package com.flighttracker.service.live;

import com.flighttracker.repository.Airlines;
import com.flighttracker.service.enrichment.AircraftInfo;
import com.flighttracker.service.enrichment.PaddedCallsign;

import java.util.HashMap;
import java.util.Locale;
import java.util.Map;
import java.util.Optional;
import java.util.OptionalInt;
import java.util.Set;
import java.util.function.Predicate;
import java.util.regex.Matcher;
import java.util.regex.Pattern;
import java.util.stream.Collectors;

/**
 * One search text, and how well an aircraft answers it. Text with a digit is read as a type before
 * the start of a flight number ("A380" is also Aegean's flights 800 to 809, but its flight 80 is
 * exactly what was typed and comes first); text without one as an
 * airline before a type ("Air" is Air France, then an Airbus). IB265, IBE265 and IBE0265 are one
 * flight, however the plane sends it; the callsign as typed comes first. One use, one thread: it remembers
 * its answers per type and operator, which thousands of aircraft share.
 */
final class LiveTextQuery {

    private static final int EXACT_CALLSIGN = 0;
    private static final int EXACT_FLIGHT = 1;
    private static final int CALLSIGN_START = 2;
    private static final int REGISTRATION = 3;
    private static final int LIKELY_NAME = 4;
    private static final int FLIGHT_NUMBER = 5;
    private static final int OTHER_NAME = 6;
    private static final int CALLSIGN_PART = 7;

    /** Shorter text than this is only read as part of a callsign. */
    private static final int MIN_NAME_LENGTH = 3;

    private static final Pattern FLIGHT = Pattern.compile("([A-Z0-9]{2})0*(\\d+[A-Z]?)");
    private static final Pattern AIRLINE_CALLSIGN = Pattern.compile("([A-Z]{3})\\d.*");

    private final String text;
    private final String compact;
    private final String unpadded;
    private final boolean hasDigit;
    /** Starts of the callsigns of the flight number, if the text is one: "BAW784" for "BA784". */
    private final Set<String> flightCallsigns;
    private final Set<String> airlineCodes;
    private final Predicate<String> namesType;
    private final Map<String, Boolean> types = new HashMap<>();
    private final Map<String, Boolean> operators = new HashMap<>();

    LiveTextQuery(String text) {
        this.text = text.toUpperCase(Locale.ROOT);
        this.compact = AircraftTypes.compact(text);
        this.unpadded = PaddedCallsign.unpadded(compact);
        this.hasDigit = compact.chars().anyMatch(Character::isDigit);
        this.flightCallsigns = flightCallsigns(compact);
        boolean canName = compact.length() >= MIN_NAME_LENGTH;
        this.airlineCodes = canName ? Airlines.icaoCodesNamed(text) : Set.of();
        this.namesType = AircraftTypes.matching(text).orElse(model -> false);
    }

    /** The aircraft's rank, 0 the best; empty when it does not answer the text. */
    OptionalInt rank(String callsign, AircraftInfo info) {
        String cs = callsign == null ? "" : callsign.trim().toUpperCase(Locale.ROOT);
        String flight = PaddedCallsign.unpadded(cs);
        if (!cs.isEmpty() && cs.equals(compact)) return OptionalInt.of(EXACT_CALLSIGN);
        if (!cs.isEmpty() && (flight.equals(unpadded) || flightCallsigns.contains(flight))) return OptionalInt.of(EXACT_FLIGHT);
        if (cs.startsWith(text) || !compact.isEmpty() && (cs.startsWith(compact) || flight.startsWith(compact))) return OptionalInt.of(CALLSIGN_START);
        if (info != null && isRegistration(info.registration())) return OptionalInt.of(REGISTRATION);
        boolean type = info != null && isType(info.model());
        if (type && hasDigit) return OptionalInt.of(LIKELY_NAME);
        if (flightCallsigns.stream().anyMatch(flight::startsWith)) return OptionalInt.of(FLIGHT_NUMBER);
        if (isAirline(cs, info)) return OptionalInt.of(hasDigit ? OTHER_NAME : LIKELY_NAME);
        if (type) return OptionalInt.of(OTHER_NAME);
        return cs.contains(text) ? OptionalInt.of(CALLSIGN_PART) : OptionalInt.empty();
    }

    /** The name of the airline whose callsign this is, if we know it. */
    static Optional<String> airlineOf(String callsign) {
        return airlineCode(callsign == null ? "" : callsign.trim()).flatMap(Airlines::nameOf);
    }

    private static Optional<String> airlineCode(String callsign) {
        Matcher m = AIRLINE_CALLSIGN.matcher(callsign);
        return m.matches() ? Optional.of(m.group(1)) : Optional.empty();
    }

    private static Set<String> flightCallsigns(String compact) {
        Matcher m = FLIGHT.matcher(compact);
        if (!m.matches()) return Set.of();
        return Airlines.icaoCodesOf(m.group(1)).stream().map(icao -> icao + m.group(2)).collect(Collectors.toUnmodifiableSet());
    }

    /** With or without its hyphen. A few letters alone are too often a word ("Del" for Delta): then the whole of it. */
    private boolean isRegistration(String registration) {
        if (registration == null || compact.length() < MIN_NAME_LENGTH) return false;
        String own = AircraftTypes.compact(registration);
        return hasDigit || text.contains("-") ? own.startsWith(compact) : own.equals(compact);
    }

    private boolean isType(String model) {
        return model != null && types.computeIfAbsent(model, namesType::test);
    }

    private boolean isAirline(String callsign, AircraftInfo info) {
        if (compact.length() < MIN_NAME_LENGTH) return false;
        if (!airlineCodes.isEmpty() && airlineCode(callsign).filter(airlineCodes::contains).isPresent()) return true;
        String operator = info == null ? null : info.operator();
        return operator != null && operators.computeIfAbsent(operator, o -> Airlines.hasWords(o, text));
    }
}
