package com.flighttracker.service.live;

import com.flighttracker.dto.AirportFlights;
import com.flighttracker.dto.AirportFlights.Flight;
import com.flighttracker.model.Airport;
import com.flighttracker.repository.AirportOtherNames;
import com.flighttracker.repository.AirportRepository;
import com.flighttracker.service.LiveVisibilityWindows;
import com.flighttracker.service.coverage.RunwayIndex;
import com.flighttracker.service.coverage.TrackState;
import com.flighttracker.service.enrichment.AircraftEnrichmentService;
import com.flighttracker.service.enrichment.Route;
import org.springframework.stereotype.Service;

import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.util.ArrayList;
import java.util.Comparator;
import java.util.EnumSet;
import java.util.HashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Objects;
import java.util.Optional;
import java.util.Set;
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

    /** At most this many arrivals that should be landing: lost reception around an airport must not push out the ones still heard. */
    static final int DUE_LIMIT = 5;

    /** One airport's answer is reused this long, however many clients have its sheet open. */
    static final Duration CACHE_TTL = Duration.ofSeconds(15);

    /** An aircraft on the ground this close to the airport's reference point is at that airport. */
    private static final double AT_AIRPORT_M = 10_000;

    /** Not heard from for this long, an aircraft is quiet; the frontend's limit too (STALE_POSITION_WARN_MS). */
    static final Duration QUIET_AFTER = Duration.ofMinutes(10);

    private record Cached(AirportFlights flights, Instant expiresAt) {
        boolean expired(Instant now) {
            return !now.isBefore(expiresAt);
        }
    }

    /** Said by a provider or inferred, for an aircraft whose last report was still from the air. */
    private static final Set<TrackState> LANDED =
            EnumSet.of(TrackState.LANDED_INFERRED, TrackState.LANDED_CONFIRMED, TrackState.AT_GATE);

    /**
     * @param silence    time since the aircraft was last heard from
     * @param etaMinutes null for a departure, and for an arrival that is down, due or whose ETA isn't known
     * @param due        an arrival with nothing heard lately that by the estimate has reached the airport
     */
    private record Candidate(LiveAircraft aircraft, Route route, double distanceM, Duration silence, boolean landed,
                             Long etaMinutes, boolean due) {
        boolean atAirport() {
            return distanceM <= AT_AIRPORT_M;
        }

        boolean down() {
            return landed || aircraft.onGround();
        }

        int group() {
            if (down()) return 4;
            if (due) return quiet(silence) ? 2 : 0;
            return etaMinutes != null ? 1 : 3;
        }

        /** Due, and not silent for so long that the flight counts as over (as in the dossier): LIST_LIMIT never drops it. */
        boolean alwaysListed() {
            return due && silence.compareTo(LiveVisibilityWindows.PRESUMED_LANDED_SILENCE) <= 0;
        }

        /** Orders the due ones by when they were heard from; the others have no say here. */
        Duration dueSilence() {
            return due ? silence : Duration.ZERO;
        }
    }

    private static boolean quiet(Duration silence) {
        return silence.compareTo(QUIET_AFTER) > 0;
    }

    /**
     * The arrivals that should be landing now, then the soonest to land, those that should have
     * landed a while ago, those without an ETA, and what is on the ground. Of the due ones the last
     * heard from is first, of the rest the nearest. A departure is never due and has no ETA, so
     * departures are nearest first.
     */
    private static final Comparator<Candidate> LIST_ORDER = Comparator.comparingInt(Candidate::group)
            .thenComparing(Candidate::dueSilence)
            .thenComparing(Candidate::etaMinutes, Comparator.nullsLast(Comparator.naturalOrder()))
            .thenComparingDouble(Candidate::distanceM)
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
            boolean arriving = airport.icaoCode().equals(route.destinationAirport());
            boolean departing = airport.icaoCode().equals(route.originAirport());
            // Not one of this airport's flights, or one back to where it started ("ARN → ARN").
            if (arriving == departing) continue;
            Candidate c = candidate(airport, a, route, arriving, now);
            // On the ground somewhere else, a departure has already landed.
            boolean landedElsewhere = c.down() && !c.atAirport();
            if (arriving) arrivals.add(c);
            else if (!landedElsewhere) departures.add(c);
        }
        AirportNames names = new AirportNames(airportRepository);
        return new AirportFlights(list(departures, names), departures.size(), list(arrivals, names), arrivals.size());
    }

    private Candidate candidate(Airport airport, LiveAircraft a, Route route, boolean arriving, Instant now) {
        boolean landed = LANDED.contains(liveStateStore.stateOf(a));
        Duration silence = Duration.between(a.observedAt(), now);
        Long minutes = arriving && !landed ? etaMinutes(a, route, silence) : null;
        boolean due = minutes != null && (a.gap() != null || quiet(silence))
                && (minutes <= 0 || quiet(silence) && minutesFromLastReport(a, route) <= silence.toMinutes());
        return new Candidate(a, route, distanceM(airport, a), silence, landed, due ? null : minutes, due);
    }

    /**
     * The dossier's ETA. A quiet aircraft without an estimated position still stands where it was
     * last heard from, so the time since then comes off.
     */
    private static Long etaMinutes(LiveAircraft a, Route route, Duration silence) {
        Long minutes = EtaEstimate.minutes(LiveStateStore.toFlightPosition(a),
                route.destinationAirportLat(), route.destinationAirportLon());
        boolean atLastReport = a.estimatedLatitude() == null;
        return minutes != null && atLastReport && quiet(silence) ? Long.valueOf(minutes - silence.toMinutes()) : minutes;
    }

    /**
     * Minutes to the airport when last heard from. Dead reckoning follows the last heading, so one
     * that turned towards the airport later is estimated beside it and never gets there.
     */
    private static long minutesFromLastReport(LiveAircraft a, Route route) {
        double metres = RunwayIndex.distanceM(route.destinationAirportLat(), route.destinationAirportLon(), a.latitude(), a.longitude());
        return Math.round(metres / a.velocityMs() / 60);
    }

    private static double distanceM(Airport airport, LiveAircraft a) {
        if (airport.latitude() == null || airport.longitude() == null) return Double.MAX_VALUE;
        return RunwayIndex.distanceM(airport.latitude(), airport.longitude(), a.displayLatitude(), a.displayLongitude());
    }

    private static List<Flight> list(List<Candidate> candidates, AirportNames names) {
        List<Candidate> listed = new ArrayList<>(candidates);
        candidates.stream().filter(Candidate::due).sorted(LIST_ORDER).skip(DUE_LIMIT).forEach(listed::remove);
        // What the limit cuts is the far end of the list, never one of these that should be landing.
        return listed.stream().sorted(LIST_ORDER)
                .sorted(Comparator.comparing(c -> !c.alwaysListed()))
                .limit(LIST_LIMIT)
                .sorted(LIST_ORDER)
                .map(c -> toFlight(c, names)).toList();
    }

    private static Flight toFlight(Candidate c, AirportNames names) {
        LiveAircraft a = c.aircraft();
        Route r = c.route();
        return new Flight(a.icao24(), a.callsign(), a.observedAt(), a.displayLatitude(), a.displayLongitude(), a.headingDeg(),
                a.onGround(), c.atAirport(), c.landed(), c.etaMinutes(), c.due(),
                r.originAirport(), names.iata(r.originAirport()), names.name(r.originAirport(), r.originAirportName()),
                r.destinationAirport(), names.iata(r.destinationAirport()), names.name(r.destinationAirport(), r.destinationAirportName()));
    }
}
