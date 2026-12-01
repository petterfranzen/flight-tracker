package com.flighttracker.controller;

import com.flighttracker.dto.Bounds;
import org.springframework.http.HttpStatus;
import org.springframework.web.bind.annotation.RequestParam;
import org.springframework.web.server.ResponseStatusException;

/** The required viewport query parameters of the zoomed-out /api/flights endpoints. */
public record BboxParams(@RequestParam double latMin,
                         @RequestParam double latMax,
                         @RequestParam double lonMin,
                         @RequestParam double lonMax) {

    Bounds bounds() {
        return requireValid(new Bounds(latMin, latMax, lonMin, lonMax));
    }

    /**
     * A bbox edge of {@code NaN} or {@code Infinity} parses as a double but bounds
     * nothing, and a latitude past ±90 or a longitude past ±180 is not on the map,
     * so each is a {@code 400} like any other malformed bbox. The frontend clamps
     * its viewport to those ranges before it asks ({@code FlightMap.getBounds}),
     * including after a pan across the antimeridian.
     */
    static Bounds requireValid(Bounds bounds) {
        if (!bounds.isFinite()) {
            throw new ResponseStatusException(HttpStatus.BAD_REQUEST, "bbox edges must be finite numbers");
        }
        if (!bounds.isInRange()) {
            throw new ResponseStatusException(HttpStatus.BAD_REQUEST, "bbox edges must be within lat ±90, lon ±180");
        }
        return bounds;
    }
}
