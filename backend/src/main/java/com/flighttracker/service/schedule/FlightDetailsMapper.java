package com.flighttracker.service.schedule;

import tools.jackson.databind.JsonNode;
import tools.jackson.databind.ObjectMapper;

import java.time.Instant;
import java.util.ArrayList;
import java.util.Collection;
import java.util.List;
import java.util.Locale;
import java.util.Optional;
import java.util.Set;
import java.util.stream.Collectors;

import static com.flighttracker.service.confirmation.AeroDataBoxJson.entries;
import static com.flighttracker.service.confirmation.AeroDataBoxJson.text;
import static com.flighttracker.service.confirmation.AeroDataBoxJson.time;

/**
 * Reads an AeroDataBox per-flight (dated) answer and maps it to {@link FlightDetails}. Kept apart
 * from {@link FlightDetailsService} so the mapping can be unit-tested against recorded JSON with no
 * HTTP and no clock.
 *
 * <p>The dated variant {@code /flights/{searchBy}/{number}/{date}} answers with an array of entries —
 * one per flight on that local date, plus extra entries for codeshares and multi-leg flights. Each
 * entry carries both ends: {@code departure} and {@code arrival}, each an airport movement with
 * {@code airport.iata}, {@code airport.name}, a {@code terminal}, a {@code gate} and the
 * {@code scheduledTime}/{@code revisedTime}/{@code runwayTime} objects. AeroDataBox times are its own
 * format ({@code "2026-12-06 10:05Z"}), not ISO. An object is read as a one-element array and every
 * field may be absent or null; unknown fields are ignored.
 */
final class FlightDetailsMapper {

    private static final ObjectMapper MAPPER = new ObjectMapper();

    private FlightDetailsMapper() {
    }

    /** One entry of the response, reduced to what {@link FlightDetails} needs. */
    record Leg(FlightEnd departure, FlightEnd arrival, String status, String codeshareStatus,
               String aircraftModel, String registration) {

        /** True when either end is one of {@code airports} (IATA codes, upper case). */
        boolean touches(Set<String> airports) {
            return airports.contains(code(departure)) || airports.contains(code(arrival));
        }

        /** The entry operated by the queried airline itself, not one of its codeshares. */
        boolean isOperator() {
            return codeshareStatus != null && codeshareStatus.equalsIgnoreCase("IsOperator");
        }

        private static String code(FlightEnd end) {
            return end == null || end.iata() == null ? "" : end.iata().toUpperCase(Locale.ROOT);
        }
    }

    /** Every entry of the answer, or an empty list for a blank body or an empty array. */
    static List<Leg> parse(String body) {
        if (body == null || body.isBlank()) return List.of();
        List<Leg> out = new ArrayList<>();
        for (JsonNode n : entries(MAPPER.readTree(body))) out.add(leg(n));
        return out;
    }

    /**
     * The one entry that is the watched flight, mapped to {@link FlightDetails}; empty for an empty
     * array. {@code watchedAirports} are the IATA codes of the watched flight's own route, if known.
     */
    static Optional<FlightDetails> map(String body, Collection<String> watchedAirports, Instant fetchedAt) {
        List<Leg> legs = parse(body);
        if (legs.isEmpty()) return Optional.empty();
        Leg leg = select(legs, normalize(watchedAirports));
        return Optional.of(new FlightDetails(leg.departure(), leg.arrival(), leg.status(),
                leg.aircraftModel(), leg.registration(), fetchedAt));
    }

    /**
     * The entry most likely to be the watched flight: the first whose departure or arrival IATA is
     * one of {@code watchedAirports}, else the first operated by the airline itself, else the first
     * entry at all. A codeshare list or a multi-leg flight is why more than one entry comes back.
     */
    static Leg select(List<Leg> legs, Set<String> watchedAirports) {
        if (!watchedAirports.isEmpty()) {
            Optional<Leg> match = legs.stream().filter(l -> l.touches(watchedAirports)).findFirst();
            if (match.isPresent()) return match.get();
        }
        return legs.stream().filter(Leg::isOperator).findFirst().orElse(legs.get(0));
    }

    private static Set<String> normalize(Collection<String> airports) {
        if (airports == null) return Set.of();
        return airports.stream()
                .filter(a -> a != null && !a.isBlank())
                .map(a -> a.trim().toUpperCase(Locale.ROOT))
                .collect(Collectors.toUnmodifiableSet());
    }

    private static Leg leg(JsonNode n) {
        return new Leg(
                end(n.path("departure")),
                end(n.path("arrival")),
                text(n.path("status")),
                text(n.path("codeshareStatus")),
                text(n.path("aircraft").path("model")),
                text(n.path("aircraft").path("reg")));
    }

    private static FlightEnd end(JsonNode movement) {
        JsonNode airport = movement.path("airport");
        return new FlightEnd(
                text(airport.path("iata")),
                text(airport.path("name")),
                text(movement.path("terminal")),
                text(movement.path("gate")),
                time(movement.path("scheduledTime")),
                time(movement.path("revisedTime")),
                time(movement.path("runwayTime")));
    }

}
