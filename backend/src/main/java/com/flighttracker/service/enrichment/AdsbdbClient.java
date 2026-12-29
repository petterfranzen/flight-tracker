package com.flighttracker.service.enrichment;

import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.http.client.SimpleClientHttpRequestFactory;
import org.springframework.stereotype.Component;
import org.springframework.web.client.HttpClientErrorException;
import org.springframework.web.client.RestClient;

import java.util.Optional;

/**
 * Looks up aircraft type/registration/operator by icao24 via adsbdb.com.
 * OpenSky's own per-icao24 metadata endpoint (/metadata/aircraft/icao/...)
 * was permanently removed (410 Gone, even authenticated) — adsbdb.com is a
 * free, no-auth alternative that still serves this. Best-effort: any
 * failure (including "we don't have this aircraft") degrades to empty
 * rather than propagating, since this is dossier enrichment, not core data.
 *
 * Used by both AgentOrchestrator's eager enrichment of newly hot-polled
 * aircraft and AircraftController's on-demand enrichment for aircraft the
 * global sweep found but nobody's looked at yet.
 */
@Component
public class AdsbdbClient {

    private static final Logger log = LoggerFactory.getLogger(AdsbdbClient.class);

    private final RestClient client;

    public AdsbdbClient(@Value("${flighttracker.enrichment.adsbdb-base-url:https://api.adsbdb.com/v0}") String baseUrl) {
        SimpleClientHttpRequestFactory requestFactory = new SimpleClientHttpRequestFactory();
        requestFactory.setConnectTimeout(5_000);
        requestFactory.setReadTimeout(10_000);
        this.client = RestClient.builder()
                .baseUrl(baseUrl)
                .requestFactory(requestFactory)
                .build();
    }

    /** Outcome of a lookup — a miss is stampable, a failure isn't. */
    public enum LookupStatus { FOUND, NOT_FOUND, THROTTLED, FAILED }

    public Optional<AircraftInfo> fetchAircraftInfo(String icao24) {
        return lookupAircraft(icao24).info();
    }

    public record AircraftLookup(LookupStatus status, Optional<AircraftInfo> info) {
        static AircraftLookup of(LookupStatus status) {
            return new AircraftLookup(status, Optional.empty());
        }
    }

    /**
     * Same lookup as fetchAircraftInfo, but says *why* nothing came back:
     * NOT_FOUND (adsbdb answered and has no record
     * for this icao24 — 404, or a 200 with no usable fields) is a real
     * answer; THROTTLED (429) and FAILED (anything else: 5xx, timeout, I/O,
     * parse) are not, and must not be recorded as if the aircraft had been
     * looked up for good.
     */
    public AircraftLookup lookupAircraft(String icao24) {
        try {
            AdsbdbAircraftResponse body = client.get()
                    .uri("/aircraft/{icao24}", icao24)
                    .retrieve()
                    .body(AdsbdbAircraftResponse.class);
            return aircraftOf(body).flatMap(Aircraft::toInfo)
                    .map(info -> new AircraftLookup(LookupStatus.FOUND, Optional.of(info)))
                    .orElseGet(() -> AircraftLookup.of(LookupStatus.NOT_FOUND));
        } catch (HttpClientErrorException.TooManyRequests e) {
            return AircraftLookup.of(LookupStatus.THROTTLED);
        } catch (HttpClientErrorException.NotFound e) {
            return AircraftLookup.of(LookupStatus.NOT_FOUND);
        } catch (Exception e) {
            log.debug("adsbdb aircraft lookup failed for {}: {}", icao24, e.toString());
            return AircraftLookup.of(LookupStatus.FAILED);
        }
    }

    private static Optional<Aircraft> aircraftOf(AdsbdbAircraftResponse body) {
        return Optional.ofNullable(body)
                .map(AdsbdbAircraftResponse::response)
                .map(AdsbdbResponseBody::aircraft);
    }

    private record AdsbdbAircraftResponse(AdsbdbResponseBody response) {
    }

    private record AdsbdbResponseBody(Aircraft aircraft) {
    }

    // Field names match adsbdb's JSON keys directly (snake_case, no
    // camelCase conversion configured on the shared ObjectMapper).
    private record Aircraft(String type, String manufacturer, String registration, String registered_owner) {

        String model() {
            if (manufacturer == null || type == null) {
                return type;
            }
            if (!manufacturer.isEmpty() && typeOpensWithManufacturer()) {
                // The type repeats the manufacturer ("Boeing BOEING 737-8200"):
                // the shared word is shown once, spelled as the manufacturer
                // field spells it.
                return manufacturer + type.substring(manufacturer.length());
            }
            return manufacturer + " " + type;
        }

        /** Whether type opens with manufacturer as a whole word, in any case. */
        private boolean typeOpensWithManufacturer() {
            if (type.length() < manufacturer.length()) {
                return false;
            }
            String head = type.substring(0, manufacturer.length());
            if (!head.equalsIgnoreCase(manufacturer)) {
                return false;
            }
            int boundary = manufacturer.length();
            return boundary == type.length() || !Character.isLetterOrDigit(type.charAt(boundary));
        }

        Optional<AircraftInfo> toInfo() {
            String model = model();
            boolean empty = model == null && registration == null && registered_owner == null;
            return empty ? Optional.empty() : Optional.of(new AircraftInfo(model, registration, registered_owner));
        }
    }
}
