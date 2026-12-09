package com.flighttracker.service.confirmation;

import tools.jackson.databind.JsonNode;

import java.time.Instant;
import java.time.OffsetDateTime;
import java.time.format.DateTimeParseException;
import java.util.ArrayList;
import java.util.List;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * Reading AeroDataBox's own JSON idioms: its time format, and its habit of answering with an array
 * whose members may be absent or null. Shared by the two places that speak to it — the arrival
 * confirmation ({@link AeroDataBoxResponse}) and the watched-flight details
 * ({@code com.flighttracker.service.schedule.FlightDetailsMapper}) — because it is the same wire.
 */
public final class AeroDataBoxJson {

    private static final Pattern TIME = Pattern.compile(
            "(\\d{4}-\\d{2}-\\d{2})[ T](\\d{2}:\\d{2}(?::\\d{2}(?:\\.\\d+)?)?)\\s*(Z|z|[+-]\\d{2}(?::?\\d{2})?)?");

    private AeroDataBoxJson() {
    }

    /** A member as a trimmed non-empty string, or null when absent, null or blank. */
    public static String text(JsonNode node) {
        if (node == null || node.isMissingNode() || node.isNull()) return null;
        String s = node.asText().trim();
        return s.isEmpty() ? null : s;
    }

    /** The {@code utc} member of a time object such as {@code {"utc": "2025-01-12 05:09Z", "local": "..."}}. */
    public static Instant time(JsonNode node) {
        return parseTime(text(node.path("utc")));
    }

    /** Every element of an array, or the object itself as a one-element list; empty for anything else. */
    public static List<JsonNode> entries(JsonNode root) {
        List<JsonNode> nodes = new ArrayList<>();
        if (root.isArray()) root.forEach(nodes::add);
        else if (root.isObject()) nodes.add(root);
        return nodes;
    }

    /**
     * AeroDataBox times are {@code yyyy-MM-dd HH:mm} followed by {@code Z} or {@code +HH:mm}. Also accepts
     * ISO with a {@code T}, optional seconds, an offset without a colon and no offset at all (then UTC:
     * the fields are named utc). Null for anything else.
     */
    public static Instant parseTime(String value) {
        if (value == null) return null;
        Matcher m = TIME.matcher(value.trim());
        if (!m.matches()) return null;
        String time = m.group(2).length() == 5 ? m.group(2) + ":00" : m.group(2);
        try {
            return OffsetDateTime.parse(m.group(1) + "T" + time + isoZone(m.group(3))).toInstant();
        } catch (DateTimeParseException e) {
            return null;
        }
    }

    /** {@code Z} for none or Z, else the offset as {@code ±HH:mm}. */
    private static String isoZone(String zone) {
        if (zone == null || zone.equalsIgnoreCase("Z")) return "Z";
        String digits = zone.substring(1).replace(":", "");
        String minutes = digits.length() > 2 ? digits.substring(2) : "00";
        return zone.charAt(0) + digits.substring(0, 2) + ":" + minutes;
    }
}
