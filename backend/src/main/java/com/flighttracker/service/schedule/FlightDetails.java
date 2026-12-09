package com.flighttracker.service.schedule;

import java.time.Instant;

/**
 * Both ends of one flight, as AeroDataBox's per-flight lookup gives them. A Swedavia board only
 * knows the Swedish end of a watched flight, so this fills in the other end — the departure's
 * airport, terminal, gate and delay — in one per-flight call.
 *
 * <p>{@code departure} and {@code arrival} each carry their own {@link FlightEnd}; {@code status} is
 * AeroDataBox's own state ({@code Expected}, {@code Boarding}, {@code Departed}, {@code Arrived},
 * ...), and {@code fetchedAt} is when this answer was asked for, so a consumer can tell how fresh it
 * is. Every field is nullable.
 */
public record FlightDetails(
        FlightEnd departure,
        FlightEnd arrival,
        String status,
        String aircraftModel,
        String registration,
        Instant fetchedAt) {

    /** The best departure time known: actual, else revised, else scheduled. */
    public Instant departureBest() {
        return best(departure);
    }

    /** The best arrival time known: actual, else revised, else scheduled. */
    public Instant arrivalBest() {
        return best(arrival);
    }

    private static Instant best(FlightEnd end) {
        if (end == null) return null;
        if (end.actual() != null) return end.actual();
        return end.revised() != null ? end.revised() : end.scheduled();
    }
}
