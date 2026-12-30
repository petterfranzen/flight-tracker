package com.flighttracker.service;

import com.flighttracker.model.FlightPosition;
import com.flighttracker.repository.FlightPositionRepository;
import com.flighttracker.service.FlightPhaseClassifier.FlightPhase;
import org.springframework.stereotype.Component;

import java.time.Duration;
import java.time.Instant;
import java.util.Optional;

/** The flight phase the panel shows beside a report's altitude and vertical rate. */
@Component
public class FlightPhases {

    // An older altitude says nothing about what the aircraft is doing now: many report
    // only every six minutes, and one that has levelled off would still read as climbing.
    private static final Duration TREND_WINDOW = Duration.ofMinutes(3);

    private final FlightPositionRepository positionRepository;

    public FlightPhases(FlightPositionRepository positionRepository) {
        this.positionRepository = positionRepository;
    }

    /** Empty when the report has nothing to go by. */
    public Optional<FlightPhase> of(FlightPosition p) {
        FlightPhase phase = FlightPhaseClassifier.shown(p.onGround(), p.altitudeM(), p.verticalRateMs(), recentAltitude(p));
        return Optional.ofNullable(phase == FlightPhase.LEVEL && isCruising(p) ? FlightPhase.CRUISING : phase);
    }

    private Double recentAltitude(FlightPosition p) {
        if (p.onGround() || !FlightPhaseClassifier.needsTrend(p.verticalRateMs())) return null;
        Instant at = p.observedAt();
        return positionRepository.findEarliestAltitudeBetween(p.icao24(), at.minus(TREND_WINDOW), at).orElse(null);
    }

    private boolean isCruising(FlightPosition p) {
        if (p.altitudeM() == null || p.altitudeM() < FlightPhaseClassifier.MIN_CRUISE_ALTITUDE_M) return false;
        Optional<Double> highest = positionRepository.findCurrentLegTakeoffTime(p.icao24())
                .flatMap(legStart -> positionRepository.findMaxAltitudeSince(p.icao24(), legStart));
        return highest.isPresent() && FlightPhaseClassifier.isCruise(p.altitudeM(), highest.get());
    }
}
