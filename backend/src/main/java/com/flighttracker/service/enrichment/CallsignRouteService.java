package com.flighttracker.service.enrichment;

import com.flighttracker.model.Airport;
import com.flighttracker.repository.AirportRepository;
import com.flighttracker.service.live.LiveAircraft;
import com.flighttracker.service.live.LiveStateStore;
import org.springframework.boot.context.event.ApplicationReadyEvent;
import org.springframework.context.event.EventListener;
import org.springframework.scheduling.annotation.Scheduled;
import org.springframework.stereotype.Service;

import java.util.ArrayList;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Optional;
import java.util.concurrent.TimeUnit;
import java.util.function.Function;
import java.util.stream.Collectors;

/**
 * Origin/destination per *callsign* — what a flight actually is. Airlines
 * fly a new flight number on every leg, so keying the route by callsign
 * means a turnaround (AMS→ARN, then ARN→AMS under another number) picks up
 * the new route by itself.
 *
 * <p>The routes are VRS standing data, a public file of scheduled routes that
 * {@link RouteFileUpdater} keeps a copy of; this holds it in memory, so every
 * answer is immediate and nothing here calls out. A route is a schedule, not
 * an observation, so it is only given when the aircraft is, or on this same
 * flight has been, somewhere that route could take it (see {@link RouteFit}
 * and {@link FlightLegs}).
 */
@Service
public class CallsignRouteService {

    private final LiveStateStore liveStateStore;
    private final AirportRepository airportRepository;
    private final FlightLegs flightLegs = new FlightLegs();
    private volatile RouteBook book = RouteBook.EMPTY;
    private volatile Map<String, Airport> airports = Map.of();

    public CallsignRouteService(LiveStateStore liveStateStore, AirportRepository airportRepository) {
        this.liveStateStore = liveStateStore;
        this.airportRepository = airportRepository;
    }

    /** The airport table in memory, so a lookup costs no query; again once a new database has been filled. */
    @EventListener({ApplicationReadyEvent.class, AirportsSyncedEvent.class})
    void loadAirports() {
        airports = airportRepository.findAll().stream()
                .collect(Collectors.toUnmodifiableMap(Airport::icaoCode, Function.identity()));
    }

    /** Replaces every route at once; readers see the old book or the new one. */
    void use(RouteBook newBook) {
        book = newBook;
    }

    /** How many callsigns have a route; 0 until a file has been read. */
    int size() {
        return book.size();
    }

    /**
     * The leg this aircraft is on under this callsign, judged by its reports.
     * Empty when the callsign has no known route, the aircraft is not live, or
     * it is somewhere the route would not take it.
     *
     * <p>EstimatorAgent asks for every live aircraft every few seconds, which
     * is what keeps {@link FlightLegs} up to date; any other caller only finds
     * the answer a moment earlier.
     */
    public Optional<Route> routeFor(String icao24, String callsign) {
        String c = normalize(callsign);
        if (c == null || icao24 == null) return Optional.empty();
        LiveAircraft live = liveStateStore.get(icao24).orElse(null);
        if (live == null) return Optional.empty();
        List<String> codes = book.airports(c);
        // Not toList(): an airport missing from our table stays as a null call.
        List<Airport> calls = new ArrayList<>(codes.size());
        for (String code : codes) calls.add(airports.get(code));

        String current = normalize(live.callsign());
        // Only the flight it is on now may change what is remembered of it.
        int leg = current == null || current.equals(c)
                ? flightLegs.legOf(c, codes, calls, live) : RouteFit.legFor(calls, live);
        return leg == RouteFit.NONE ? Optional.empty() : Optional.of(route(calls.get(leg), calls.get(leg + 1)));
    }

    /** Aircraft that are no longer live need no memory; one that reports again starts afresh. */
    @Scheduled(fixedDelay = 1, timeUnit = TimeUnit.HOURS)
    void forgetGoneAircraft() {
        flightLegs.keepOnly(icao24 -> liveStateStore.get(icao24).isPresent());
    }

    private static Route route(Airport from, Airport to) {
        return new Route(from.icaoCode(), from.name(), from.latitude(), from.longitude(),
                to.icaoCode(), to.name(), to.latitude(), to.longitude());
    }

    /** Trimmed, upper-case; null for anything too short to be a flight number. */
    static String normalize(String callsign) {
        if (callsign == null) return null;
        String c = callsign.trim().toUpperCase(Locale.ROOT);
        return c.length() < 3 ? null : c;
    }
}
