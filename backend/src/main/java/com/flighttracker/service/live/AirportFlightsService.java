package com.flighttracker.service.live;

import com.flighttracker.dto.AirportFlights;
import com.flighttracker.dto.AirportFlights.Flight;
import com.flighttracker.model.Airport;
import com.flighttracker.repository.AirportOtherNames;
import com.flighttracker.repository.AirportRepository;
import com.flighttracker.service.LiveVisibilityWindows;
import com.flighttracker.service.coverage.RunwayIndex;
import com.flighttracker.service.enrichment.AircraftEnrichmentService;
import com.flighttracker.service.enrichment.Route;
import org.springframework.stereotype.Service;

import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.util.ArrayList;
import java.util.Comparator;
import java.util.HashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Objects;
import java.util.Optional;
import java.util.concurrent.ConcurrentHashMap;
import java.util.regex.Pattern;

/**
 * Departures and arrivals for the airport sheet, from what is already in memory: live aircraft
 * matched on the route known for their callsign (AircraftEnrichmentService.knownRoute), never an
 * upstream call. So it is the flights being tracked now, not the airport's timetable.
 */
@Service
public class AirportFlightsService {

    /** At most this many flights in each list. */
    public static final int LIST_LIMIT = 20;

    /** One airport's answer is reused this long, however many clients have its sheet open. */
    static final Duration CACHE_TTL = Duration.ofSeconds(15);

    /** An aircraft on the ground this close to the airport's reference point is at that airport. */
    private static final double AT_AIRPORT_M = 10_000;

    private record Cached(AirportFlights flights, Instant expiresAt) {
        boolean expired(Instant now) {
            return !now.isBefore(expiresAt);
        }
    }

    private record Candidate(LiveAircraft aircraft, Route route, double distanceM) {
        boolean atAirport() {
            return distanceM <= AT_AIRPORT_M;
        }
    }

    private static final Comparator<Candidate> NEAREST_FIRST = Comparator.comparingDouble(Candidate::distanceM)
            .thenComparing(c -> c.aircraft().icao24());

    private final LiveStateStore liveStateStore;
    private final AircraftEnrichmentService enrichmentService;
    private final AirportRepository airportRepository;
    private final Clock clock;
    /** Answers by ICAO code. */
    private final ConcurrentHashMap<String, Cached> cache = new ConcurrentHashMap<>();
    /** The same answers by the code asked for, so that a reused one costs no airport lookup. */
    private final ConcurrentHashMap<String, Cached> byCode = new ConcurrentHashMap<>();

    public AirportFlightsService(LiveStateStore liveStateStore, AircraftEnrichmentService enrichmentService,
                                 AirportRepository airportRepository, Clock clock) {
        this.liveStateStore = liveStateStore;
        this.enrichmentService = enrichmentService;
        this.airportRepository = airportRepository;
        this.clock = clock;
    }

    /** The flights of the airport with this IATA or ICAO code; empty when there is no such airport. */
    public Optional<AirportFlights> forAirport(String code) {
        String upper = code.trim().toUpperCase(Locale.ROOT);
        Instant now = clock.instant();
        cache.values().removeIf(c -> c.expired(now));
        byCode.values().removeIf(c -> c.expired(now));
        Cached known = byCode.get(upper);
        if (known != null) return Optional.of(known.flights());
        return airportRepository.findByIataCode(upper)
                .or(() -> airportRepository.findById(upper))
                .map(airport -> {
                    Cached answer = cache.computeIfAbsent(airport.icaoCode(),
                            k -> new Cached(find(airport, now), now.plus(CACHE_TTL)));
                    byCode.put(upper, answer);
                    return answer.flights();
                });
    }

    /**
     * The airport a search text means, for the search box: the one with exactly that IATA or ICAO
     * code if the sheet can open it (but "Kobe" is the city, see icaoCodeForExactIataOrIcao), else a
     * well-known city's main airport ("London" is Heathrow), else the best of those whose code,
     * name, city or other name contains the text. Best is where a word starts with the text
     * ("Nice" before Venice), then the most tracked flights. Only airports the sheet can open: with an IATA code and a position.
     */
    public Optional<Airport> search(String text) {
        // An exact code the sheet cannot open does not end the search: LIMA is an airfield, and "Lima" a city.
        Optional<Airport> exact = airportRepository.icaoCodeForExactIataOrIcao(text)
                .flatMap(airportRepository::findById).filter(AirportFlightsService::canOpen)
                .or(() -> AirportOtherNames.mainAirportOf(text)
                        .flatMap(airportRepository::findById).filter(AirportFlightsService::canOpen));
        if (exact.isPresent()) return exact;
        List<Airport> matches = airportRepository.findMatching(text).stream().filter(AirportFlightsService::canOpen).toList();
        if (matches.size() < 2) return matches.stream().findFirst();
        Pattern wordStart = Pattern.compile("(?U)\\b" + Pattern.quote(AirportOtherNames.plainLetters(text)));
        Map<String, Integer> traffic = trackedFlightsByAirport();
        return matches.stream().min(Comparator
                .comparing((Airport a) -> !wordStart.matcher(allNames(a)).find())
                .thenComparing(a -> -traffic.getOrDefault(a.icaoCode(), 0))
                .thenComparing(Airport::name));
    }

    private static String allNames(Airport a) {
        return AirportOtherNames.plainLetters(a.name() + " " + Objects.toString(a.municipality(), "") + " "
                + String.join(" ", AirportOtherNames.of(a.icaoCode())));
    }

    private static boolean canOpen(Airport a) {
        return a.iataCode() != null && a.latitude() != null && a.longitude() != null;
    }

    private Map<String, Integer> trackedFlightsByAirport() {
        Instant since = clock.instant().minus(LiveVisibilityWindows.ACTIVE_TRAFFIC_WINDOW);
        Map<String, Integer> counts = new HashMap<>();
        for (LiveAircraft a : liveStateStore.liveAircraft(since, since)) {
            enrichmentService.knownRoute(a.icao24(), a.callsign()).ifPresent(route -> {
                if (route.originAirport() != null) counts.merge(route.originAirport(), 1, Integer::sum);
                if (route.destinationAirport() != null) counts.merge(route.destinationAirport(), 1, Integer::sum);
            });
        }
        return counts;
    }

    private AirportFlights find(Airport airport, Instant now) {
        // Only what has reported lately: the map keeps silent aircraft for
        // many hours more, but those flights are no longer arriving anywhere.
        Instant since = now.minus(LiveVisibilityWindows.ACTIVE_TRAFFIC_WINDOW);
        List<Candidate> departures = new ArrayList<>();
        List<Candidate> arrivals = new ArrayList<>();
        for (LiveAircraft a : liveStateStore.liveAircraft(since, since)) {
            Route route = enrichmentService.knownRoute(a.icao24(), a.callsign()).orElse(null);
            if (route == null) continue;
            Candidate c = new Candidate(a, route, distanceM(airport, a));
            // On the ground somewhere else, a departure has already landed.
            boolean landedElsewhere = a.onGround() && !c.atAirport();
            // A flight back to where it started counts once, as an arrival.
            if (airport.icaoCode().equals(route.destinationAirport())) arrivals.add(c);
            else if (airport.icaoCode().equals(route.originAirport()) && !landedElsewhere) departures.add(c);
        }
        AirportNames names = new AirportNames(airportRepository);
        return new AirportFlights(nearest(departures, names), departures.size(), nearest(arrivals, names), arrivals.size());
    }

    private static double distanceM(Airport airport, LiveAircraft a) {
        if (airport.latitude() == null || airport.longitude() == null) return Double.MAX_VALUE;
        return RunwayIndex.distanceM(airport.latitude(), airport.longitude(), a.displayLatitude(), a.displayLongitude());
    }

    private static List<Flight> nearest(List<Candidate> candidates, AirportNames names) {
        return candidates.stream().sorted(NEAREST_FIRST).limit(LIST_LIMIT).map(c -> toFlight(c, names)).toList();
    }

    private static Flight toFlight(Candidate c, AirportNames names) {
        LiveAircraft a = c.aircraft();
        Route r = c.route();
        return new Flight(a.icao24(), a.callsign(), a.observedAt(), a.displayLatitude(), a.displayLongitude(), a.headingDeg(),
                a.onGround(), c.atAirport(),
                r.originAirport(), names.iata(r.originAirport()), names.name(r.originAirport(), r.originAirportName()),
                r.destinationAirport(), names.iata(r.destinationAirport()), names.name(r.destinationAirport(), r.destinationAirportName()));
    }
}
