package com.flighttracker.service.enrichment;

/**
 * Aircraft type/registration/operator, from the aircraft file or adsbdb.com. Any field may be null.
 *
 * @param typeCode the ICAO type code ("A20N"), known only from the aircraft file
 */
public record AircraftInfo(String model, String registration, String operator, String typeCode) {

    public AircraftInfo(String model, String registration, String operator) {
        this(model, registration, operator, null);
    }
}
