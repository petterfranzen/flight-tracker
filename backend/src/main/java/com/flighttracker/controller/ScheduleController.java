package com.flighttracker.controller;

import com.flighttracker.model.FlightPosition;
import com.flighttracker.service.LiveVisibilityWindows;
import com.flighttracker.service.coverage.TrackState;
import com.flighttracker.service.live.LiveStateStore;
import com.flighttracker.service.schedule.DetailsRateLimiter;
import com.flighttracker.service.schedule.FlightDetails;
import com.flighttracker.service.schedule.FlightDetailsService;
import com.flighttracker.service.schedule.FlightScheduleService;
import com.flighttracker.service.schedule.ScheduledFlight;
import jakarta.servlet.http.HttpServletRequest;
import org.springframework.http.HttpStatus;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RequestParam;
import org.springframework.web.bind.annotation.RestController;
import org.springframework.web.server.ResponseStatusException;

import java.time.Duration;
import java.time.Instant;
import java.time.LocalDate;
import java.time.format.DateTimeParseException;
import java.util.EnumSet;
import java.util.List;
import java.util.Locale;
import java.util.Optional;
import java.util.Set;
import java.util.regex.Pattern;

/**
 * Find a flight before it is airborne: by flight number ({@code ?flight=BA778}) or by route
 * ({@code ?from=LHR,LGW,LCY&to=ARN}), on a date (default today, Swedish time). Each row carries the
 * live aircraft's icao24 once one with the flight's callsign is flying near its time, so a watched
 * flight polls this one endpoint and links to the plane when it appears.
 */
@RestController
@RequestMapping("/api/schedule")
public class ScheduleController {

    /** A callsign repeats every day; only a flight within this window of now can be the one in the air. */
    static final Duration MATCH_WINDOW = Duration.ofHours(12);

    private static final Set<TrackState> LANDED = EnumSet.of(TrackState.ON_GROUND, TrackState.LANDED_INFERRED,
            TrackState.LANDED_CONFIRMED, TrackState.AT_GATE);
    /** Swedavia's codes for a flight still at the gate (scheduled, plan filed, sequenced), or no code at all. */
    private static final Set<String> NOT_LEFT = Set.of("", "SCH", "FPL", "SEQ");

    /** "ok", "stale" (an older board stood in for one that failed) or "incomplete" (a board is missing). */
    public static final String STATUS_HEADER = "X-Schedule-Status";

    /** A flight number after upper-casing: two airline characters, 1-4 digits, an optional letter. */
    static final Pattern FLIGHT_NUMBER = Pattern.compile("^[A-Z0-9]{2}\\d{1,4}[A-Z]?$");
    /** How far around today a details date may fall: yesterday (a just-departed flight) to a week ahead. */
    static final int DAYS_BACK = 1;
    static final int DAYS_AHEAD = 7;

    private final FlightScheduleService schedule;
    private final FlightDetailsService details;
    private final LiveStateStore liveStateStore;
    private final DetailsRateLimiter detailsLimiter;

    public ScheduleController(FlightScheduleService schedule, FlightDetailsService details, LiveStateStore liveStateStore,
                              DetailsRateLimiter detailsLimiter) {
        this.schedule = schedule;
        this.details = details;
        this.liveStateStore = liveStateStore;
        this.detailsLimiter = detailsLimiter;
    }

    @GetMapping("/search")
    public ResponseEntity<List<ScheduledFlight>> search(@RequestParam(required = false) String flight,
                                        @RequestParam(required = false) String from,
                                        @RequestParam(required = false) String to,
                                        @RequestParam(required = false) String airport,
                                        @RequestParam(required = false) String date) {
        return search(new ScheduleSearchParams(flight, from, to, airport, date));
    }

    /** The search itself, on parameters already bound by {@link #search(String, String, String, String, String)}. */
    public ResponseEntity<List<ScheduledFlight>> search(ScheduleSearchParams params) {
        if (!schedule.available()) {
            throw new ResponseStatusException(HttpStatus.SERVICE_UNAVAILABLE, "Flight schedules need a Swedavia API key");
        }
        LocalDate day = params.day(schedule::today);
        FlightScheduleService.Outcome outcome = new FlightScheduleService.Outcome();
        List<ScheduledFlight> found = find(params, day, outcome);
        return ResponseEntity.ok().header(STATUS_HEADER, outcome.status())
                .body(found.stream().map(this::withLive).toList());
    }

    /**
     * Both ends of one flight from AeroDataBox ({@code ?flight=FR4693&date=2026-12-06}): the Swedish
     * end a Swedavia board already knows, plus the departure's airport, terminal, gate and times. The
     * controllers answers the JSON, or {@code 204} when nothing is known; a flight number or date that
     * is malformed or out of range is a {@code 400}. Covered by the same (open) security as /search.
     * Each call can spend paid AeroDataBox units, so a client gets at most
     * {@value DetailsRateLimiter#MAX_PER_HOUR} an hour; over that it is a {@code 429} with
     * {@code Retry-After}, before any lookup (#547).
     */
    @GetMapping("/details")
    public ResponseEntity<FlightDetails> details(@RequestParam(required = false) String flight,
                                                 @RequestParam(required = false) String date,
                                                 HttpServletRequest request) {
        String number = flightNumber(flight);
        LocalDate day = detailsDay(date);
        Optional<Duration> retryAfter = detailsLimiter.tryAcquire(request);
        if (retryAfter.isPresent()) {
            long seconds = Math.max(1, retryAfter.get().toSeconds());
            return ResponseEntity.status(HttpStatus.TOO_MANY_REQUESTS).header("Retry-After", String.valueOf(seconds)).build();
        }
        return details.details(number, day)
                .map(ResponseEntity::ok)
                .orElseGet(() -> ResponseEntity.noContent().build());
    }

    /** The flight number, upper-cased and validated; anything unlike {@code FR4693} is a 400. */
    static String flightNumber(String flight) {
        String value = flight == null ? "" : flight.replaceAll("\\s+", "").toUpperCase(Locale.ROOT);
        if (!FLIGHT_NUMBER.matcher(value).matches()) {
            throw new ResponseStatusException(HttpStatus.BAD_REQUEST, "flight must be a flight number such as FR4693");
        }
        return value;
    }

    /** The requested day (yyyy-MM-dd), which must be within a day back and a week ahead of today. */
    LocalDate detailsDay(String date) {
        LocalDate day;
        try {
            day = LocalDate.parse(date == null ? "" : date.trim());
        } catch (DateTimeParseException e) {
            throw new ResponseStatusException(HttpStatus.BAD_REQUEST, "date must be yyyy-MM-dd");
        }
        LocalDate today = schedule.today();
        if (day.isBefore(today.minusDays(DAYS_BACK)) || day.isAfter(today.plusDays(DAYS_AHEAD))) {
            throw new ResponseStatusException(HttpStatus.BAD_REQUEST,
                    "date must be within " + DAYS_BACK + " day back and " + DAYS_AHEAD + " days ahead");
        }
        return day;
    }

    private List<ScheduledFlight> find(ScheduleSearchParams q, LocalDate day, FlightScheduleService.Outcome outcome) {
        if (q.byFlightNumber()) return schedule.byFlightNumber(q.flight(), day, q.airportCodes(), outcome);
        if (q.byRoute()) return schedule.byRoute(q.fromCodes(), q.toCodes(), day, outcome);
        throw new ResponseStatusException(HttpStatus.BAD_REQUEST, "give flight, or from and to");
    }

    /**
     * Whether this plane is the flight in the air. Not one that has landed, by its own report, the
     * estimator or a provider. And while the board says the flight hasn't left, a plane silent for
     * hours is more likely yesterday's flight with the same callsign.
     */
    private boolean isFlying(ScheduledFlight f, FlightPosition p, Instant now) {
        if (p.onGround() || liveStateStore.trackState(p.icao24()).filter(LANDED::contains).isPresent()) return false;
        return !NOT_LEFT.contains(f.statusCode() == null ? "" : f.statusCode())
                || p.observedAt().isAfter(now.minus(LiveVisibilityWindows.ACTIVE_TRAFFIC_WINDOW));
    }

    private ScheduledFlight withLive(ScheduledFlight f) {
        if (f.callsign() == null || !withinMatchWindow(f.bestTime())) return f;
        Instant now = Instant.now();
        return liveStateStore.searchByCallsign(f.callsign(), now.minus(LiveVisibilityWindows.STALE_AIRBORNE_BOUND),
                        now.minus(LiveVisibilityWindows.LANDED_VISIBILITY), 10).stream()
                .filter(p -> f.callsign().equalsIgnoreCase(p.callsign()) && isFlying(f, p, now))
                .findFirst().map(FlightPosition::icao24).map(f::withLive).orElse(f);
    }

    private static boolean withinMatchWindow(Instant when) {
        return when != null && Duration.between(when, Instant.now()).abs().compareTo(MATCH_WINDOW) <= 0;
    }
}
