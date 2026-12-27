package com.flighttracker.dto;

import java.util.stream.DoubleStream;

/** A lat/lon bounding box — the current map viewport, or a query filter. */
public record Bounds(double latMin, double latMax, double lonMin, double lonMax) {

    private static final double KM_PER_DEG_LAT = 111.32;

    public boolean contains(double latitude, double longitude) {
        return latitude >= latMin && latitude <= latMax && longitude >= lonMin && longitude <= lonMax;
    }

    /** Latitude range times longitude range, in square degrees. */
    public double areaSqDeg() {
        return (latMax - latMin) * (lonMax - lonMin);
    }

    /** This box grown by {@code km} on every side, kept within ±90 and ±180. */
    public Bounds paddedKm(double km) {
        double lat = km / KM_PER_DEG_LAT;
        // A degree of longitude is shortest at the edge nearest a pole; the floor keeps it finite there.
        double cos = Math.cos(Math.toRadians(Math.max(Math.abs(latMin), Math.abs(latMax))));
        double lon = lat / Math.max(cos, 0.05);
        return new Bounds(Math.max(-90, latMin - lat), Math.min(90, latMax + lat),
                Math.max(-180, lonMin - lon), Math.min(180, lonMax + lon));
    }

    /** True when every edge is a real number; a NaN or infinite edge bounds nothing. */
    public boolean isFinite() {
        return DoubleStream.of(latMin, latMax, lonMin, lonMax).allMatch(Double::isFinite);
    }

    /** True when every edge is a real latitude (±90) or longitude (±180). */
    public boolean isInRange() {
        return Math.abs(latMin) <= 90 && Math.abs(latMax) <= 90 && Math.abs(lonMin) <= 180 && Math.abs(lonMax) <= 180;
    }
}
