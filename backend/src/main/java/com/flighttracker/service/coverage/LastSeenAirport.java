package com.flighttracker.service.coverage;

import com.flighttracker.model.Airport;
import com.flighttracker.service.enrichment.AirportLookupService;
import com.flighttracker.service.live.LiveAircraft;
import org.springframework.stereotype.Component;

/**
 * The airport an aircraft's last report was at: on the ground or low, with a
 * runway threshold close by. A plane passing high over an airport was not at
 * it. Answered from the in-memory runway index and the local airport table,
 * never from a provider.
 */
@Component
public class LastSeenAirport {

    /** Large airports spread their stands and thresholds over several km. */
    static final double AT_AIRPORT_M = 10_000;
    static final double LOW_ABOVE_RUNWAY_M = 1_000;

    private final RunwayIndex runwayIndex;
    private final AirportLookupService airportLookupService;

    public LastSeenAirport(RunwayIndex runwayIndex, AirportLookupService airportLookupService) {
        this.runwayIndex = runwayIndex;
        this.airportLookupService = airportLookupService;
    }

    /** IATA code, else ICAO; null when the last report was at no airport. */
    public String codeFor(LiveAircraft a) {
        return runwayIndex.near(a.latitude(), a.longitude(), AT_AIRPORT_M).stream()
                .filter(r -> a.onGround() || isLowOver(r, a.altitudeM()))
                .findFirst()
                .map(r -> airportLookupService.lookup(r.airportIcao()).map(Airport::iataCode)
                        .filter(iata -> !iata.isBlank()).orElse(r.airportIcao()))
                .orElse(null);
    }

    private static boolean isLowOver(Runway r, Double altitudeM) {
        double elevationM = r.elevationM() == null ? 0 : r.elevationM();
        return altitudeM != null && altitudeM - elevationM <= LOW_ABOVE_RUNWAY_M;
    }
}
