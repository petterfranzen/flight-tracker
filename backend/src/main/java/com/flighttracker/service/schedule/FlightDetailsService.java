package com.flighttracker.service.schedule;

import com.flighttracker.observability.PhaseLogger;
import com.flighttracker.service.confirmation.AeroDataBoxSettings;
import com.flighttracker.service.confirmation.ConfirmationBudgets;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.http.HttpHeaders;
import org.springframework.http.HttpStatusCode;
import org.springframework.http.MediaType;
import org.springframework.http.client.SimpleClientHttpRequestFactory;
import org.springframework.stereotype.Service;
import org.springframework.web.client.RestClient;

import java.io.IOException;
import java.io.InputStream;
import java.nio.charset.StandardCharsets;
import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.time.LocalDate;
import java.util.Collection;
import java.util.Map;
import java.util.Optional;
import java.util.Set;
import java.util.concurrent.ConcurrentHashMap;

/**
 * The other end of a watched flight. {@link FlightScheduleService} reads Swedavia boards, which only
 * cover the Swedish airport, so a watched FR4693 STN->ARN shows just its arrival; AeroDataBox knows
 * both ends of a flight in one per-flight lookup, this service's own budget and cache.
 *
 * <p>One lookup is {@code GET {base}/flights/{searchBy}/{number}/{date}?withAircraftImage=false&withLocation=false}
 * (the dated variant; same base, host and key as {@link AeroDataBoxSettings} gives
 * {@code AeroDataBoxArrivalProvider}). It answers with an array of entries — one flight, plus
 * codeshares and multi-leg flights — mapped by {@link FlightDetailsMapper}; 204 and an empty array
 * mean nothing is known. Every real call is charged {@value #CALL_COST} units to the
 * {@value #BUDGET_ID} budget in {@link ConfirmationBudgets} (limits under
 * {@code flighttracker.confirmation.providers.aerodatabox-details}), which is separate from the
 * arrival-confirmation budget so watching flights cannot spend the confirmation quota.
 *
 * <p>A per-flight lookup is expensive on a small quota, so answers are cached in memory, keyed by
 * flight number and date: the first lookup fetches, a flight departing within {@value #NEAR_DEPARTURE}
 * is refreshed once its answer is older than {@link #NEAR_DEPARTURE_MAX_AGE} (gates are assigned
 * late), otherwise an answer stands for up to {@link #TTL}, and never past {@link #MAX_AGE} — the
 * Basic plan's 7-day caching limit. When the budget is spent or the API fails the cached answer is
 * served if there is one, else nothing; the controller never sees an exception from here.
 */
@Service
public class FlightDetailsService {

    private static final Logger log = LoggerFactory.getLogger(FlightDetailsService.class);

    /** Budget id in {@link ConfirmationBudgets}; the limits live under providers.aerodatabox-details. */
    public static final String BUDGET_ID = "aerodatabox-details";
    /** One dated per-flight lookup is Tier 2, two units, as the nearest-flight variant also is. */
    static final int CALL_COST = 2;
    /** A flight departing within this window is worth re-asking, because its gate is assigned late. */
    static final Duration NEAR_DEPARTURE = Duration.ofHours(3);
    /** While inside that window, an answer older than this is refreshed. */
    static final Duration NEAR_DEPARTURE_MAX_AGE = Duration.ofMinutes(45);
    /** Outside that window an answer stands this long. */
    static final Duration TTL = Duration.ofHours(6);
    /** A hard ceiling: the Basic plan's terms allow caching for 7 days at most. */
    static final Duration MAX_AGE = Duration.ofDays(7);
    /** After a charged call fails, the flight is not asked again for this long (#547). */
    static final Duration FAILURE_TTL = Duration.ofMinutes(10);

    private static final String KEY_HEADER = "X-RapidAPI-Key";
    private static final String HOST_HEADER = "X-RapidAPI-Host";
    private static final int CONNECT_TIMEOUT_MS = 5_000;
    private static final int READ_TIMEOUT_MS = 10_000;

    /** One HTTP exchange, read out before the connection closes. */
    private record Http(int status, String body) { }

    /** A cached answer (possibly empty) and when it was fetched. */
    private record Cached(Optional<FlightDetails> details, Instant fetchedAt) { }

    private final RestClient client;
    private final Clock clock;
    private final ConfirmationBudgets budgets;
    private final PhaseLogger phases;
    private final boolean flag;
    private final String apiKey;
    private final String host;
    private final String searchBy;

    private final Map<String, Cached> cache = new ConcurrentHashMap<>();
    /** When a charged call for a key last failed; a repeat inside FAILURE_TTL is not charged again. */
    private final Map<String, Instant> failedAt = new ConcurrentHashMap<>();

    @Autowired
    public FlightDetailsService(AeroDataBoxSettings settings, ConfirmationBudgets budgets, Clock clock, PhaseLogger phases) {
        this(settings, budgets, clock, phases, defaultBuilder());
    }

    /** For tests: a builder that may already be bound to a mock server. */
    FlightDetailsService(AeroDataBoxSettings settings, ConfirmationBudgets budgets, Clock clock, PhaseLogger phases,
                         RestClient.Builder builder) {
        this.flag = settings.enabled();
        this.apiKey = settings.apiKey() == null ? "" : settings.apiKey().trim();
        this.host = settings.host();
        this.searchBy = settings.searchByOrDefault();
        this.budgets = budgets;
        this.clock = clock;
        this.phases = phases;
        this.client = builder.baseUrl(settings.baseUrl()).build();
        if (flag && this.apiKey.isEmpty()) {
            log.info("AeroDataBox flight details are disabled: no AERODATABOX_API_KEY configured");
        }
    }

    private static RestClient.Builder defaultBuilder() {
        SimpleClientHttpRequestFactory requestFactory = new SimpleClientHttpRequestFactory();
        requestFactory.setConnectTimeout(CONNECT_TIMEOUT_MS);
        requestFactory.setReadTimeout(READ_TIMEOUT_MS);
        return RestClient.builder().requestFactory(requestFactory);
    }

    /** The flag is on and a key is configured. */
    public boolean available() {
        return flag && !apiKey.isEmpty();
    }

    /** Both ends of the flight on the given local date, or empty when nothing is known. */
    public Optional<FlightDetails> details(String flightNumber, LocalDate date) {
        return details(flightNumber, date, Set.of());
    }

    /**
     * As {@link #details(String, LocalDate)}, but preferring an entry whose departure or arrival is
     * one of {@code watchedAirports} — the watched flight's own route, when the caller knows it.
     */
    Optional<FlightDetails> details(String flightNumber, LocalDate date, Collection<String> watchedAirports) {
        String key = flightNumber + "|" + date;
        Instant now = clock.instant();
        Cached cached = cache.get(key);
        if (cached != null && !stale(cached, now)) return cached.details;
        if (recentlyFailed(key, now)) return cached != null ? cached.details() : Optional.empty();

        Cached fresh = fetch(key, flightNumber, date, watchedAirports, now);
        if (fresh != null) {
            failedAt.remove(key);
            cache.put(key, fresh);
            return fresh.details();
        }
        // Budget spent or the call failed: the stale cached answer, if any, still beats nothing.
        return cached != null ? cached.details() : Optional.empty();
    }

    /** True while a failed call for this key is younger than {@link #FAILURE_TTL}; forgets older failures. */
    private boolean recentlyFailed(String key, Instant now) {
        Instant failed = failedAt.get(key);
        if (failed == null) return false;
        if (Duration.between(failed, now).compareTo(FAILURE_TTL) < 0) return true;
        failedAt.remove(key, failed);
        return false;
    }

    /** Records a failed, charged call, and drops expired failures so the map stays small. */
    private void recordFailure(String key, Instant now) {
        failedAt.put(key, now);
        if (failedAt.size() > 256) {
            failedAt.values().removeIf(at -> Duration.between(at, now).compareTo(FAILURE_TTL) >= 0);
        }
    }

    /**
     * One lookup, or null when none could be made (disabled, budget spent, or a failed call). A failed
     * call has been charged, so it is recorded and not repeated for {@link #FAILURE_TTL}; a spent
     * budget is not recorded, so the lookup is tried again once the budget allows.
     */
    private Cached fetch(String key, String flightNumber, LocalDate date, Collection<String> watchedAirports, Instant now) {
        if (!available()) return null;
        if (!budgets.tryCharge(BUDGET_ID, CALL_COST)) {
            log.debug("AeroDataBox details for {} are out of budget", flightNumber);
            return null;
        }
        Http http;
        try {
            http = get(flightNumber, date);
        } catch (RuntimeException e) {
            log.debug("AeroDataBox details for {} failed: {}", flightNumber, e.toString());
            phases.degraded("AeroDataBox details unreachable: " + e.getClass().getSimpleName());
            recordFailure(key, now);
            return null;
        }
        Cached answer = interpret(http, flightNumber, watchedAirports, now);
        if (answer == null) recordFailure(key, now);
        return answer;
    }

    private Cached interpret(Http http, String flightNumber, Collection<String> watchedAirports, Instant now) {
        int status = http.status();
        if (status == 204) return new Cached(Optional.empty(), now);
        if (status >= 200 && status < 300) {
            try {
                return new Cached(FlightDetailsMapper.map(http.body(), watchedAirports, now), now);
            } catch (RuntimeException e) {
                log.warn("AeroDataBox details for {} answered with a body that could not be read: {}", flightNumber, e.toString());
                phases.degraded("AeroDataBox details answered with an unreadable body");
                return null;
            }
        }
        log.warn("AeroDataBox details for {} answered {}", flightNumber, status);
        phases.degraded("AeroDataBox details answered " + status);
        return null;
    }

    private Http get(String flightNumber, LocalDate date) {
        return client.get()
                .uri("/flights/{searchBy}/{number}/{date}?withAircraftImage=false&withLocation=false",
                        searchBy, flightNumber, date)
                .header(KEY_HEADER, apiKey)
                .header(HOST_HEADER, host)
                .header(HttpHeaders.ACCEPT, MediaType.APPLICATION_JSON_VALUE)
                .exchange((req, res) -> {
                    String body;
                    try (InputStream in = res.getBody()) {
                        body = new String(in.readAllBytes(), StandardCharsets.UTF_8);
                    } catch (IOException e) {
                        body = null;
                    }
                    HttpStatusCode code = res.getStatusCode();
                    return new Http(code.value(), body);
                });
    }

    /** True when the cached answer must be refetched: past 7 days, past the TTL, or near departure and old. */
    private static boolean stale(Cached cached, Instant now) {
        Duration age = Duration.between(cached.fetchedAt(), now);
        if (age.compareTo(MAX_AGE) >= 0) return true;
        Instant departure = cached.details().map(FlightDetails::departureBest).orElse(null);
        if (departure != null) {
            Duration until = Duration.between(now, departure);
            if (!until.isNegative() && until.compareTo(NEAR_DEPARTURE) <= 0
                    && age.compareTo(NEAR_DEPARTURE_MAX_AGE) >= 0) {
                return true;
            }
        }
        return age.compareTo(TTL) >= 0;
    }
}
