package com.flighttracker.service.live;

import com.flighttracker.repository.AircraftRepository;
import com.flighttracker.service.enrichment.AircraftInfo;
import org.springframework.stereotype.Component;

import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.util.Collection;
import java.util.HashMap;
import java.util.Map;
import java.util.Set;
import java.util.stream.Collectors;

/**
 * Type, registration and operator of the live aircraft, for the search box: read from the
 * {@code aircraft} table in one query, at most once a minute and only while somebody searches, and
 * kept in memory for the live ones. An aircraft whose details were never looked up is not in it.
 */
@Component
public class LiveAircraftInfo {

    static final Duration MAX_AGE = Duration.ofMinutes(1);

    private final AircraftRepository repository;
    private final Clock clock;
    private Map<String, AircraftInfo> byIcao24 = Map.of();
    private Instant loadedAt = Instant.MIN;

    public LiveAircraftInfo(AircraftRepository repository, Clock clock) {
        this.repository = repository;
        this.clock = clock;
    }

    /** What is known of the live aircraft, by icao24; up to a minute old. */
    public synchronized Map<String, AircraftInfo> of(Collection<LiveAircraft> live) {
        Instant now = clock.instant();
        if (loadedAt.isBefore(now.minus(MAX_AGE))) {
            byIcao24 = load(live.stream().map(LiveAircraft::icao24).collect(Collectors.toSet()));
            loadedAt = now;
        }
        return byIcao24;
    }

    private Map<String, AircraftInfo> load(Set<String> live) {
        Map<String, AircraftInfo> loaded = new HashMap<>();
        Map<String, String> names = new HashMap<>(); // thousands of aircraft share a few hundred types and operators
        repository.forEachWithInfo((icao24, info) -> {
            if (!live.contains(icao24)) return;
            loaded.put(icao24, new AircraftInfo(shared(names, info.model()), info.registration(), shared(names, info.operator())));
        });
        return loaded;
    }

    private static String shared(Map<String, String> names, String name) {
        return name == null ? null : names.computeIfAbsent(name, n -> n);
    }
}
