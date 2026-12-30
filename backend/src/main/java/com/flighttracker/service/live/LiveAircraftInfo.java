package com.flighttracker.service.live;

import com.flighttracker.repository.AircraftRepository;
import com.flighttracker.service.enrichment.AircraftDirectory;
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
 * Type, registration and operator of the live aircraft, for the search box: from the aircraft file,
 * and from the {@code aircraft} table (one query) for what adsbdb answered. Put together at most once
 * a minute and only while somebody searches. An aircraft neither knows is not in it.
 */
@Component
public class LiveAircraftInfo {

    static final Duration MAX_AGE = Duration.ofMinutes(1);

    private final AircraftRepository repository;
    private final AircraftDirectory directory;
    private final Clock clock;
    private Map<String, AircraftInfo> byIcao24 = Map.of();
    private Instant loadedAt = Instant.MIN;

    public LiveAircraftInfo(AircraftRepository repository, AircraftDirectory directory, Clock clock) {
        this.repository = repository;
        this.directory = directory;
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
        for (String icao24 : live) {
            AircraftInfo own = directory.complete(icao24, null);
            if (own.registration() != null) loaded.put(icao24, own);
        }
        Map<String, String> names = new HashMap<>(); // thousands of aircraft share a few hundred types and operators
        repository.forEachWithInfo((icao24, info) -> {
            if (!live.contains(icao24)) return;
            AircraftInfo saved = new AircraftInfo(shared(names, info.model()), info.registration(), shared(names, info.operator()));
            loaded.put(icao24, directory.complete(icao24, saved));
        });
        return loaded;
    }

    private static String shared(Map<String, String> names, String name) {
        return name == null ? null : names.computeIfAbsent(name, n -> n);
    }
}
