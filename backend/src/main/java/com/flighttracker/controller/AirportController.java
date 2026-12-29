package com.flighttracker.controller;

import com.flighttracker.dto.AirportFlights;
import com.flighttracker.dto.AirportInfo;
import com.flighttracker.model.Airport;
import com.flighttracker.repository.AirportRepository;
import com.flighttracker.service.live.AirportFlightsRateLimiter;
import com.flighttracker.service.live.AirportFlightsService;
import com.flighttracker.service.live.AirportSearchRateLimiter;
import jakarta.servlet.http.HttpServletRequest;
import org.springframework.http.HttpStatus;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RequestParam;
import org.springframework.web.bind.annotation.RestController;
import org.springframework.web.server.ResponseStatusException;

import java.time.Duration;
import java.util.List;
import java.util.Optional;

/**
 * Was AirportGatesController. It also served /api/airports/gates, which
 * proxied live Overpass queries for one airport's terminal/apron/hangar/
 * gate geometry, because no bundled dataset carried airport layouts and
 * the map's canvas renderer had nothing to draw at close zoom without it.
 * That endpoint and its OverpassAirportGatesClient are gone: the map now
 * renders vector tiles whose `aeroway` layer already carries apron,
 * runway, taxiway and gate geometry for every airport on earth, so the
 * layout is simply present the moment it's in view — no request, no
 * multi-second wait on a shared public Overpass instance, and no cache to
 * keep. See cyberpunkMapStyle.ts.
 */
@RestController
@RequestMapping("/api/airports")
public class AirportController {

    /** The longest {@code code} looked up; an IATA code is 3 letters. */
    static final int MAX_CODE_LENGTH = 8;

    /** The shortest search text looked up: one letter matches most airports. The box waits for as many (flightSearch.ts). */
    static final int MIN_SEARCH_LENGTH = 2;

    private final AirportRepository airportRepository;
    private final AirportFlightsService airportFlights;
    private final AirportFlightsRateLimiter flightsLimiter;
    private final AirportSearchRateLimiter searchLimiter;

    public AirportController(AirportRepository airportRepository, AirportFlightsService airportFlights,
                             AirportFlightsRateLimiter flightsLimiter, AirportSearchRateLimiter searchLimiter) {
        this.airportRepository = airportRepository;
        this.airportFlights = airportFlights;
        this.flightsLimiter = flightsLimiter;
        this.searchLimiter = searchLimiter;
    }

    /**
     * Static name/municipality/country for the map's airport dossier panel
     * — looked up by IATA code since that's what the map's own bundled
     * airport data (AIRPORTS, from Natural Earth) keys everything by, not
     * the icao_code the `airport` table otherwise uses as its id. 404 for a
     * code with no reference-table match, same convention as
     * AircraftController's own by-icao24 lookups. A code longer than
     * {@link #MAX_CODE_LENGTH} is a 400, never looked up.
     */
    @GetMapping("/info")
    public ResponseEntity<AirportInfo> info(@RequestParam String code) {
        requireShortCode(code);
        return airportRepository.findByIataCode(code)
                .map(AirportController::toInfo)
                .map(ResponseEntity::ok)
                .orElseGet(() -> ResponseEntity.notFound().build());
    }

    /**
     * The airport the search box's text means (name, city, IATA or ICAO code), as a list of one, or
     * an empty one: see AirportFlightsService.search. The box asks this beside
     * {@code /api/flights/search?airport=}, and too long a text is a 400 as there. Under
     * {@value #MIN_SEARCH_LENGTH} characters the list is empty; over
     * {@value AirportSearchRateLimiter#MAX_PER_HOUR} lookups an hour per client it is a 429 as for /flights.
     */
    @GetMapping("/search")
    public ResponseEntity<List<AirportInfo>> search(@RequestParam String q, HttpServletRequest request) {
        String text = FlightController.searchText(q);
        if (text.length() < MIN_SEARCH_LENGTH) return ResponseEntity.ok(List.of());
        Optional<Duration> retryAfter = searchLimiter.tryAcquire(request);
        if (retryAfter.isPresent()) return tooManyRequests(retryAfter.get());
        return ResponseEntity.ok(airportFlights.search(text).map(AirportController::toInfo).stream().toList());
    }

    /**
     * The tracked flights to and from one airport (IATA or ICAO code), for the airport sheet: live
     * state and routes already in memory, no upstream call, one airport's answer cached for a few
     * seconds. 404 and 400 as for /info; over {@value AirportFlightsRateLimiter#MAX_PER_HOUR} an
     * hour per client it is a 429 with {@code Retry-After}, before any lookup.
     */
    @GetMapping("/flights")
    public ResponseEntity<AirportFlights> flights(@RequestParam String code, HttpServletRequest request) {
        requireShortCode(code);
        Optional<Duration> retryAfter = flightsLimiter.tryAcquire(request);
        if (retryAfter.isPresent()) return tooManyRequests(retryAfter.get());
        return ResponseEntity.of(airportFlights.forAirport(code));
    }

    private static <T> ResponseEntity<T> tooManyRequests(Duration retryAfter) {
        long seconds = Math.max(1, retryAfter.toSeconds());
        return ResponseEntity.status(HttpStatus.TOO_MANY_REQUESTS).header("Retry-After", String.valueOf(seconds)).build();
    }

    private static void requireShortCode(String code) {
        if (code.length() > MAX_CODE_LENGTH) {
            throw new ResponseStatusException(HttpStatus.BAD_REQUEST, "code is too long");
        }
    }

    private static AirportInfo toInfo(Airport a) {
        return new AirportInfo(a.icaoCode(), a.iataCode(), a.name(), a.municipality(), a.country(), a.latitude(), a.longitude());
    }
}
