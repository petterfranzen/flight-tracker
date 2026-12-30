package com.flighttracker.service.enrichment;

import com.flighttracker.repository.AppStateRepository;
import com.flighttracker.service.agent.OpenSkyRateLimit;
import com.flighttracker.service.agent.PollBackoff;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.core.ParameterizedTypeReference;
import org.springframework.dao.DataAccessException;
import org.springframework.http.ResponseEntity;
import org.springframework.http.client.SimpleClientHttpRequestFactory;
import org.springframework.stereotype.Component;
import org.springframework.web.client.HttpClientErrorException;
import org.springframework.web.client.RestClient;

import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.time.LocalDate;
import java.time.ZoneOffset;
import java.util.Comparator;
import java.util.List;
import java.util.Optional;

/**
 * Two lookups against OpenSky's /flights/aircraft endpoint, both keyed off
 * the same underlying historical-flights fetch (see fetchFlights):
 * origin/destination for an aircraft's most recent leg (fetchRoute), and
 * whether that leg has actually landed (confirmLanded). Unlike /states/all
 * (what OpenSkyAgent polls), this endpoint is authenticated-only —
 * anonymous requests get a 403 "You cannot access historical flights" — so
 * it goes through {@link OpenSkyOAuthTokenProvider}. If no OAuth app is
 * configured, or the lookup fails for any reason, both methods degrade to
 * an empty result rather than failing the caller: this is enrichment, not
 * core data.
 *
 * This is called concurrently from AircraftEnrichmentService's @Async pool
 * (see AsyncConfig) and from a request thread (AircraftController's
 * on-demand enrichment/landing-check), unlike OpenSkyAgent's
 * single-threaded poll() — so unlike PollBackoff's usual single-thread
 * assumption, every access here is synchronized on the backoff instance
 * itself. This one Spring-managed singleton bean really is shared by both
 * call paths in this one process, so that synchronization is load-bearing,
 * not defensive: without it, a poll thread and a request thread could race
 * on the same PollBackoff state.
 *
 * PollBackoff alone is purely reactive — it only slows down *after*
 * OpenSky has already said no. In production this endpoint was hitting
 * 429s repeatedly (30s/60s/120s escalating backoffs, recurring): the
 * enrichment pool's 2 workers (see AsyncConfig) can both land on this
 * endpoint within the same instant, and the "api" container's on-demand
 * enrichment/landing-check adds a third, completely independent source of
 * calls with no coordination between any of them. MIN_CALL_INTERVAL below
 * is a proactive pace limit on top of that reactive backoff — capping how
 * often *this instance* will even attempt a call, regardless of demand —
 * specifically to reduce how often we trip the reactive backoff (or worse,
 * risk a harsher account-level penalty) in the first place, not to replace
 * it. A skipped-for-pacing call intentionally doesn't touch backoff at all:
 * it's not a failure, just this instance deliberately not asking yet.
 */
@Component
public class OpenSkyFlightsClient {

    private static final Logger log = LoggerFactory.getLogger(OpenSkyFlightsClient.class);
    /** app_state key of the day's route lookups; the value is {@code <UTC day> <count>}. */
    static final String ROUTE_CALLS_KEY = "opensky.route_lookups";
    private static final Duration LOOKBACK = Duration.ofHours(24);
    private static final Duration MIN_BACKOFF = Duration.ofSeconds(30);
    private static final Duration MAX_BACKOFF = Duration.ofMinutes(5);

    // Per-process cap of one real call every 15s to this endpoint,
    // regardless of how many callers want one at once — route lookups and
    // landing checks are both enrichment, not core data (see class javadoc),
    // so a caller waiting an extra few seconds is imperceptible; OpenSky
    // getting hammered by concurrent/rapid-fire requests to its historical-
    // flights endpoint isn't worth that trade. Two independent processes
    // (api + agent) each enforcing this independently means the real
    // combined worst case is double this — accepted the same way this
    // class's backoff state is already independent per process; a shared
    // cross-process limit would need DB-backed coordination (like
    // PollWindowService's hot-poll budget) for a comparatively minor,
    // already-gracefully-degrading endpoint. Revisit if 429s persist even
    // at this pace.
    private static final Duration MIN_CALL_INTERVAL = Duration.ofSeconds(15);

    private final RestClient client;
    private final String baseUrl;
    private final OpenSkyOAuthTokenProvider tokenProvider;
    private final AppStateRepository appState;
    private final Clock clock;
    private final int maxRouteCallsPerDay;
    // This endpoint's own credit budget, deliberately independent of
    // OpenSkyAgent's: /flights draws on a separate OpenSky bucket, and unlike
    // the agent's 4-credit /states/all sweep a now-24h lookback always spans
    // a midnight, so one call here costs far more. Sharing nothing is the
    // point — a spent /flights budget must not silence the sweep, and a spent
    // sweep budget must not silence route/landing lookups.
    private final OpenSkyRateLimit rateLimit = new OpenSkyRateLimit();
    private final PollBackoff backoff = new PollBackoff();
    // Guarded by synchronized (backoff) below, same lock as the backoff
    // state itself — one lock for everything this method needs to check
    // and update atomically before deciding whether to actually call out.
    private Instant lastCallAttemptAt = Instant.EPOCH;

    @Autowired
    public OpenSkyFlightsClient(
            @Value("${flighttracker.agents.opensky.base-url}") String baseUrl,
            OpenSkyOAuthTokenProvider tokenProvider,
            AppStateRepository appState,
            @Value("${flighttracker.agents.opensky.route-lookups-per-day}") int maxRouteCallsPerDay) {
        this(baseUrl, tokenProvider, appState, Clock.systemUTC(), maxRouteCallsPerDay);
    }

    /** Package-private for tests: an injected Clock pins the pacing and the credit gate without sleeping. */
    OpenSkyFlightsClient(String baseUrl, OpenSkyOAuthTokenProvider tokenProvider, AppStateRepository appState,
                         Clock clock, int maxRouteCallsPerDay) {
        this.baseUrl = baseUrl;
        this.tokenProvider = tokenProvider;
        this.appState = appState;
        this.clock = clock;
        this.maxRouteCallsPerDay = maxRouteCallsPerDay;

        SimpleClientHttpRequestFactory requestFactory = new SimpleClientHttpRequestFactory();
        requestFactory.setConnectTimeout(5_000);
        requestFactory.setReadTimeout(10_000);
        this.client = RestClient.builder().requestFactory(requestFactory).build();
    }

    // Slack for OpenSky's firstSeen vs. our own leg start: its flight
    // boundaries come from every receiver's data, ours from whatever our
    // polls happened to catch, so the two rarely agree to the minute.
    private static final Duration LEG_MATCH_TOLERANCE = Duration.ofMinutes(45);

    /**
     * Origin/destination of the flight record that belongs to the current
     * leg (started at {@code legStart}). The outer Optional is empty when
     * OpenSky was never asked (no token, cooling down, pacing, credit spent,
     * the day's route lookups used up, error — callers must not cache a miss that was never checked); the
     * inner Optional is empty when OpenSky answered but found no matching
     * record. /flights/aircraft only lists flights OpenSky has finished
     * processing, so for an aircraft still in the air its newest record is
     * the *previous* leg — taking "the latest one" regardless (as this used
     * to) is how a finished leg's destination ended up displayed for the
     * next flight. With no known leg start nothing can be matched, so
     * nothing is returned.
     */
    public Optional<Optional<Route>> fetchRoute(String icao24, Instant legStart) {
        if (legStart == null) return Optional.of(Optional.empty());
        Instant earliest = legStart.minus(LEG_MATCH_TOLERANCE);
        Optional<List<OpenSkyFlight>> flights = fetchFlights(icao24, earliest, true);
        if (flights.isEmpty()) return Optional.empty();
        Optional<Route> route = flights.get().stream()
                .filter(f -> f.firstSeen() != null && !Instant.ofEpochSecond(f.firstSeen()).isBefore(earliest))
                .filter(f -> f.estDepartureAirport() != null || f.estArrivalAirport() != null)
                .max(Comparator.comparingLong(f -> f.lastSeen() == null ? 0 : f.lastSeen()))
                .map(f -> new Route(f.estDepartureAirport(), null, null, null, f.estArrivalAirport(), null, null, null));
        return Optional.of(route);
    }

    /**
     * Confirms whether this aircraft's current leg — the one that produced
     * the report at {@code sinceObservedAt} — has actually ended at an
     * airport, rather than relying purely on our own silence+descending
     * heuristic (see LiveVisibilityWindows.PRESUMED_LANDED_SILENCE, the
     * only caller of this: AircraftEnrichmentService.checkLandingIfNeeded).
     * OpenSky computes each flight's boundaries from every contributing
     * receiver's full history, not just whatever our own poll cadence
     * happened to catch, so its lastSeen is a materially better signal
     * than "we personally stopped hearing from it" alone.
     *
     * @return whether OpenSky was reached and, if so, the confirmed landing
     *         time (OpenSky's lastSeen) for the most recent flight record
     *         whose lastSeen is at or after sinceObservedAt and which has a
     *         known arrival airport; the landedAt field is empty when
     *         OpenSky answered but found no such record.
     */
    public LandingCheck confirmLanded(String icao24, Instant sinceObservedAt) {
        Optional<List<OpenSkyFlight>> flights = fetchFlights(icao24, sinceObservedAt.minus(LEG_MATCH_TOLERANCE), false);
        if (flights.isEmpty()) return new LandingCheck(false, Optional.empty());
        Optional<Instant> landed = flights.get().stream()
                .filter(f -> f.lastSeen() != null && f.estArrivalAirport() != null)
                .map(f -> Instant.ofEpochSecond(f.lastSeen()))
                .filter(lastSeen -> !lastSeen.isBefore(sinceObservedAt))
                .max(Comparator.naturalOrder());
        return new LandingCheck(true, landed);
    }

    private Optional<List<OpenSkyFlight>> fetchFlights(String icao24, Instant from, boolean forRoute) {
        Optional<String> token = tokenProvider.getAccessToken();
        if (token.isEmpty()) return Optional.empty();

        Instant now = clock.instant();
        synchronized (backoff) {
            // OpenSky's own credit count is the honest gate here: when it has
            // told us this bucket is spent, stop asking. Gated on that alone —
            // with no headers seen yet nothing is assumed, so behaviour is
            // exactly as before.
            if (rateLimit.exhausted(now)) {
                log.debug("OpenSky flights lookup skipped: /flights credit budget spent until {}", rateLimit.resetAt());
                return Optional.empty();
            }
            if (backoff.isCoolingDown(now)) return Optional.empty();
            if (Duration.between(lastCallAttemptAt, now).compareTo(MIN_CALL_INTERVAL) < 0) {
                return Optional.empty();
            }
            if (forRoute && !takeRouteCall(now)) return Optional.empty();
            lastCallAttemptAt = now;
        }

        long end = now.getEpochSecond();
        long lookbackBegin = end - LOOKBACK.toSeconds();
        long begin = Math.max(from.getEpochSecond(), lookbackBegin);
        String url = baseUrl + "/flights/aircraft?icao24=" + icao24 + "&begin=" + begin + "&end=" + end;

        try {
            ResponseEntity<List<OpenSkyFlight>> entity = client.get()
                    .uri(url)
                    .header("Authorization", "Bearer " + token.get())
                    .retrieve()
                    .toEntity(new ParameterizedTypeReference<List<OpenSkyFlight>>() { });

            synchronized (backoff) {
                rateLimit.observe(entity.getHeaders(), now);
                backoff.recordSuccess();
            }
            List<OpenSkyFlight> flights = entity.getBody();
            return Optional.ofNullable(flights == null ? List.of() : flights);
        } catch (HttpClientErrorException.TooManyRequests e) {
            Duration wait;
            synchronized (backoff) {
                rateLimit.observe(e.getResponseHeaders(), now);
                Optional<Duration> untilReset = rateLimit.waitUntilReset(now);
                if (untilReset.isPresent()) {
                    // OpenSky told us exactly when the bucket refills; wait it
                    // out rather than climb the exponential ladder.
                    wait = untilReset.get();
                    backoff.recordFailure(wait);
                } else {
                    wait = backoff.recordFailure(MIN_BACKOFF, MAX_BACKOFF);
                }
            }
            log.warn("OpenSky flights lookup throttled (429) — backing off {}s", wait.toSeconds());
            return Optional.empty();
        } catch (HttpClientErrorException.NotFound e) {
            // OpenSky answers 404 for "no flights for this aircraft in the
            // window" — routine for anything not currently on a tracked leg,
            // so not worth a WARN on every lookup — and not a failure either:
            // OpenSky answered. Backing off on it used to stall the next
            // aircraft's route/landing lookup for no reason.
            synchronized (backoff) { backoff.recordSuccess(); }
            log.debug("OpenSky flights lookup for {}: 404 — answered with no flights", icao24);
            return Optional.of(List.of());
        } catch (Exception e) {
            synchronized (backoff) { backoff.recordFailure(MIN_BACKOFF, MAX_BACKOFF); }
            log.warn("OpenSky flights lookup failed for {}: {}", icao24, e.toString());
            return Optional.empty();
        }
    }

    /**
     * Route lookups and landing checks share OpenSky's /flights credits, and
     * only a landing check can tell that a flight has ended, so route lookups
     * get a share of the day (UTC) and no more. The count is kept in app_state,
     * so a restart does not hand out a new share. It is written before the call,
     * and without a count that can be read and written there is no lookup.
     * Called with the lock held.
     */
    private boolean takeRouteCall(Instant now) {
        String today = LocalDate.ofInstant(now, ZoneOffset.UTC).toString();
        try {
            int used = appState.get(ROUTE_CALLS_KEY).map(saved -> usedOn(today, saved)).orElse(0);
            if (used >= maxRouteCallsPerDay) return false;
            appState.put(ROUTE_CALLS_KEY, today + " " + (used + 1));
            if (used + 1 == maxRouteCallsPerDay) {
                log.info("OpenSky route lookups: today's {} are used, no more until midnight UTC", maxRouteCallsPerDay);
            }
            return true;
        } catch (DataAccessException e) {
            log.warn("OpenSky route lookup skipped: the day's count could not be read or saved: {}", e.toString());
            return false;
        }
    }

    /** The lookups in a saved count: none if it is another day's, all of them if today's is unreadable. */
    private static int usedOn(String today, String saved) {
        if (!saved.startsWith(today)) return 0;
        try {
            return Integer.parseInt(saved.substring(today.length()).trim());
        } catch (NumberFormatException e) {
            return Integer.MAX_VALUE;
        }
    }

    public record LandingCheck(boolean answered, Optional<Instant> landedAt) {}

    private record OpenSkyFlight(String icao24, Long firstSeen, Long lastSeen, String estDepartureAirport, String estArrivalAirport) {
    }
}
