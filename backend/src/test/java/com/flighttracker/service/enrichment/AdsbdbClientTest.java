package com.flighttracker.service.enrichment;

import com.flighttracker.service.enrichment.AdsbdbClient.LookupStatus;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.CsvSource;

import java.io.IOException;
import java.util.Optional;

import static org.assertj.core.api.Assertions.assertThat;

/**
 * Pins AdsbdbClient against a loopback adsbdb: how each JSON shape maps to an
 * AircraftInfo, and how each HTTP outcome maps to a LookupStatus. A miss is
 * stamped and not asked again; THROTTLED and FAILED are, so it matters which.
 */
class AdsbdbClientTest {

    private StubHttpServer adsbdb;
    private AdsbdbClient client;

    @BeforeEach
    void startStub() throws IOException {
        adsbdb = new StubHttpServer();
        client = new AdsbdbClient(adsbdb.baseUrl());
    }

    @AfterEach
    void stopStub() {
        adsbdb.close();
    }

    /** An adsbdb /aircraft answer; each field is a JSON literal (quoted string or {@code null}). */
    private record AircraftJson(String type, String manufacturer, String registration, String owner) {
        String body() {
            return "{\"response\":{\"aircraft\":{\"type\":" + type + ",\"icao_type\":\"A20N\",\"manufacturer\":"
                    + manufacturer + ",\"mode_s\":\"4AC9E5\",\"registration\":" + registration
                    + ",\"registered_owner\":" + owner + "}}}";
        }
    }

    @Test
    void foundAircraft_joinsManufacturerAndTypeIntoTheModel() {
        adsbdb.reply(200, new AircraftJson("\"A320 251N\"", "\"Airbus\"", "\"SE-ROA\"", "\"Scandinavian Airlines\"").body());

        assertThat(client.fetchAircraftInfo("4ac9e5"))
                .contains(new AircraftInfo("Airbus A320 251N", "SE-ROA", "Scandinavian Airlines"));
        assertThat(adsbdb.requests()).singleElement()
                .satisfies(r -> assertThat(r.path()).isEqualTo("/aircraft/4ac9e5"));
    }

    @Test
    void aircraftWithoutManufacturer_usesTheTypeAlone() {
        adsbdb.reply(200, new AircraftJson("\"A320 251N\"", "null", "\"SE-ROA\"", "null").body());

        assertThat(client.fetchAircraftInfo("4ac9e5")).contains(new AircraftInfo("A320 251N", "SE-ROA", null));
    }

    @Test
    void aircraftWithoutType_hasNoModelEvenWithAManufacturer() {
        adsbdb.reply(200, new AircraftJson("null", "\"Airbus\"", "\"SE-ROA\"", "null").body());

        assertThat(client.fetchAircraftInfo("4ac9e5")).contains(new AircraftInfo(null, "SE-ROA", null));
    }

    @Test
    void aircraftWithBlankRegistration_keepsItAsGiven() {
        adsbdb.reply(200, new AircraftJson("null", "null", "\"\"", "\"Private\"").body());

        assertThat(client.fetchAircraftInfo("4ac9e5")).contains(new AircraftInfo(null, "", "Private"));
    }

    @Test
    void aircraftWithNoUsableField_isEmpty() {
        adsbdb.reply(200, new AircraftJson("null", "\"Airbus\"", "null", "null").body());

        assertThat(client.fetchAircraftInfo("4ac9e5")).isEmpty();
    }

    @Test
    void foundAircraft_lookupAircraftIsFoundWithInfo() {
        adsbdb.reply(200, new AircraftJson("\"A320 251N\"", "\"Airbus\"", "\"SE-ROA\"", "\"Scandinavian Airlines\"").body());

        AdsbdbClient.AircraftLookup lookup = client.lookupAircraft("4ac9e5");

        assertThat(lookup.status()).isEqualTo(LookupStatus.FOUND);
        assertThat(lookup.info()).contains(new AircraftInfo("Airbus A320 251N", "SE-ROA", "Scandinavian Airlines"));
    }

    @ParameterizedTest(name = "HTTP {0}: {1} -> {2}")
    @CsvSource(delimiter = '|', value = {
            "200 | {\"response\":{\"aircraft\":null}} | NOT_FOUND",
            "200 | {} | NOT_FOUND",
            "404 | {\"response\":\"unknown aircraft\"} | NOT_FOUND",
            "429 | {} | THROTTLED",
            "400 | {} | FAILED",
            "500 | {} | FAILED",
            "503 | {} | FAILED",
            "200 | {\"response\": | FAILED"
    })
    void aircraftLookupThatYieldsNothing_isEmpty(int status, String json, LookupStatus expected) {
        adsbdb.reply(status, json);

        AdsbdbClient.AircraftLookup lookup = client.lookupAircraft("4ac9e5");

        assertThat(lookup.status()).isEqualTo(expected);
        assertThat(lookup.info()).isEmpty();
        // The legacy entry point still degrades every outcome to empty.
        assertThat(client.fetchAircraftInfo("4ac9e5")).isEqualTo(Optional.empty());
    }

    @Test
    void aircraftConnectionFailure_isEmpty() throws IOException {
        AdsbdbClient unreachable = new AdsbdbClient(StubHttpServer.unusedBaseUrl());

        assertThat(unreachable.lookupAircraft("4ac9e5").status()).isEqualTo(LookupStatus.FAILED);
        assertThat(unreachable.fetchAircraftInfo("4ac9e5")).isEmpty();
    }

    /**
     * adsbdb sometimes returns the manufacturer inside the type as well
     * ("Boeing" with type "BOEING 737-8200"). The model then shows it once,
     * spelled as the manufacturer field spells it. A type that merely opens
     * with the same letters ("Air" / "Airbus A320") is not a repetition.
     */
    @ParameterizedTest(name = "\"{1}\" + \"{0}\" -> \"{2}\"")
    @CsvSource(delimiter = '|', value = {
            "BOEING 737-8200 | Boeing | Boeing 737-8200",
            "Boeing 737-8200 | Boeing | Boeing 737-8200",
            "Boeing 737-8200 | BOEING | BOEING 737-8200",
            "A320 251N       | Airbus | Airbus A320 251N",
            "Airbus A320     | Air    | Air Airbus A320",
    })
    void model_showsTheManufacturerOnceWhenTheTypeRepeatsIt(String type, String manufacturer, String expected) {
        adsbdb.reply(200, new AircraftJson("\"" + type + "\"", "\"" + manufacturer + "\"", "\"SE-ROA\"", "null").body());

        assertThat(client.fetchAircraftInfo("4ac9e5").orElseThrow().model()).isEqualTo(expected);
    }

    @Test
    void model_isTheTypeAloneWhenTheManufacturerIsMissing() {
        adsbdb.reply(200, new AircraftJson("\"A320 251N\"", "null", "\"SE-ROA\"", "null").body());

        assertThat(client.fetchAircraftInfo("4ac9e5").orElseThrow().model()).isEqualTo("A320 251N");
    }

    @Test
    void model_isNullWhenTheTypeIsMissing() {
        adsbdb.reply(200, new AircraftJson("null", "\"Airbus\"", "\"SE-ROA\"", "null").body());

        assertThat(client.fetchAircraftInfo("4ac9e5").orElseThrow().model()).isNull();
    }
}
