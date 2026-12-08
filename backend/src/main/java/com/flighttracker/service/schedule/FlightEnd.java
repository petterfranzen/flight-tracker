package com.flighttracker.service.schedule;

import java.time.Instant;

/**
 * One end of a watched flight (a departure or an arrival) as AeroDataBox reports it: the airport,
 * the terminal and gate assigned to it, and its three times. Every field is nullable — the provider
 * assigns a gate late, so an early lookup has the times but no gate — and every time is a UTC
 * {@link Instant} ({@code scheduled}, {@code revised} and {@code actual}, the last being the runway
 * time: take-off for a departure, landing for an arrival).
 */
public record FlightEnd(
        String iata,
        String airportName,
        String terminal,
        String gate,
        Instant scheduled,
        Instant revised,
        Instant actual) {
}
