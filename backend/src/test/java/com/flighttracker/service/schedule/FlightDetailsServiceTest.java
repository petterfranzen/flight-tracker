package com.flighttracker.service.schedule;

import com.flighttracker.observability.PhaseLogger;
import com.flighttracker.service.confirmation.AeroDataBoxSettings;
import com.flighttracker.service.confirmation.ConfirmationBudgets;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.http.HttpStatus;
import org.springframework.http.MediaType;
import org.springframework.test.web.client.MockRestServiceServer;
import org.springframework.web.client.RestClient;

import java.io.IOException;
import java.io.InputStream;
import java.nio.charset.StandardCharsets;
import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.time.LocalDate;
import java.time.ZoneId;
import java.time.ZoneOffset;

import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.ArgumentMatchers.anyInt;
import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.times;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;
import static org.springframework.test.web.client.ExpectedCount.once;
import static org.springframework.test.web.client.ExpectedCount.twice;
import static org.springframework.test.web.client.match.MockRestRequestMatchers.requestTo;
import static org.springframework.test.web.client.response.MockRestResponseCreators.withServerError;
import static org.springframework.test.web.client.response.MockRestResponseCreators.withStatus;
import static org.springframework.test.web.client.response.MockRestResponseCreators.withSuccess;

/** The cache, the refresh rules and the budget guard of {@link FlightDetailsService}, against a mock server. */
class FlightDetailsServiceTest {

    static final String BASE = "https://aerodatabox.p.rapidapi.com";
    static final String URL = BASE + "/flights/Number/FR4693/2026-12-06?withAircraftImage=false&withLocation=false";
    static final LocalDate DATE = LocalDate.parse("2026-12-06");
    /** The fixture's departure time is 10:24Z, so a lookup at T0 (08:00Z) is 2h24m before it, inside 3h. */
    static final Instant T0 = Instant.parse("2026-12-06T08:00:00Z");

    private final MutableClock clock = new MutableClock(T0);
    private final PhaseLogger phases = mock(PhaseLogger.class);
    private RestClient.Builder builder;
    private MockRestServiceServer server;
    private ConfirmationBudgets budgets;

    @BeforeEach
    void setUp() {
        builder = RestClient.builder();
        server = MockRestServiceServer.bindTo(builder).build();
        budgets = mock(ConfirmationBudgets.class);
        when(budgets.tryCharge(FlightDetailsService.BUDGET_ID, FlightDetailsService.CALL_COST)).thenReturn(true);
        clock.set(T0);
    }

    private FlightDetailsService service() {
        AeroDataBoxSettings settings = new AeroDataBoxSettings(true, "test-key", BASE, "aerodatabox.p.rapidapi.com",
                "Number", false, 30, 180, 0);
        return new FlightDetailsService(settings, budgets, clock, phases, builder);
    }

    private void answer(String fixture) throws IOException {
        server.expect(once(), requestTo(URL)).andRespond(withSuccess(fixture(fixture), MediaType.APPLICATION_JSON));
    }

    static String fixture(String name) throws IOException {
        try (InputStream in = FlightDetailsServiceTest.class.getResourceAsStream("/aerodatabox/" + name)) {
            assertThat(in).as("fixture %s", name).isNotNull();
            return new String(in.readAllBytes(), StandardCharsets.UTF_8);
        }
    }

    @Test
    void fetchesBothEndsAndChargesTheDetailsBudget() throws IOException {
        answer("details-normal.json");

        FlightDetails d = service().details("FR4693", DATE).orElseThrow();

        assertThat(d.departure().iata()).isEqualTo("STN");
        assertThat(d.arrival().gate()).isEqualTo("D18");
        assertThat(d.fetchedAt()).isEqualTo(T0);
        server.verify();
        verify(budgets).tryCharge("aerodatabox-details", 2);
    }

    @Test
    void aSecondLookupWithinTheWindowIsServedFromTheCache() throws IOException {
        answer("details-normal.json");
        FlightDetailsService service = service();

        assertThat(service.details("FR4693", DATE)).isPresent();
        clock.set(T0.plus(Duration.ofHours(5))); // under the 6h TTL, and far past the 3h window
        assertThat(service.details("FR4693", DATE)).isPresent();

        server.verify(); // one call, not two
        verify(budgets).tryCharge("aerodatabox-details", 2); // and charged once
    }

    @Test
    void aDepartureWithinThreeHoursRefreshesOnceTheAnswerIsFortyFiveMinutesOld() throws IOException {
        answer("details-normal.json");
        answer("details-normal.json");
        FlightDetailsService service = service();

        service.details("FR4693", DATE);            // departure 2h24m away, inside 3h
        clock.set(T0.plus(Duration.ofMinutes(50))); // answer 50m old, departure still inside 3h
        service.details("FR4693", DATE);

        server.verify(); // refreshed early, well before the 6h TTL
    }

    @Test
    void answersPastTheTtlAreRefetched() throws IOException {
        answer("details-normal.json");
        answer("details-normal.json");
        FlightDetailsService service = service();

        service.details("FR4693", DATE);
        clock.set(T0.plus(Duration.ofHours(6).plusMinutes(1)));
        service.details("FR4693", DATE);

        server.verify();
    }

    @Test
    void anAnswerIsNeverKeptPastSevenDays() throws IOException {
        answer("details-empty.json");
        answer("details-empty.json");
        FlightDetailsService service = service();

        service.details("FR4693", DATE);
        clock.set(T0.plus(Duration.ofDays(7).plusMinutes(1))); // the Basic plan's caching ceiling
        service.details("FR4693", DATE);

        server.verify(); // refetched despite the empty answer
    }

    @Test
    void aSpentBudgetServesTheCachedAnswerWithoutCallingTheApi() throws IOException {
        answer("details-normal.json");
        FlightDetailsService service = service();

        assertThat(service.details("FR4693", DATE)).isPresent();
        clock.set(T0.plus(Duration.ofHours(7))); // a refresh was due, but there is no budget for it
        when(budgets.tryCharge("aerodatabox-details", 2)).thenReturn(false);

        assertThat(service.details("FR4693", DATE)).isPresent();
        server.verify(); // the cached answer, and no second call
    }

    @Test
    void aFailedCallIsNotRepeatedForTenMinutes() {
        server.expect(twice(), requestTo(URL)).andRespond(withServerError());
        FlightDetailsService service = service();

        assertThat(service.details("FR4693", DATE)).isEmpty();
        clock.set(T0.plus(Duration.ofMinutes(9)));
        assertThat(service.details("FR4693", DATE)).isEmpty();   // inside 10 min: no second call
        verify(budgets, times(1)).tryCharge(FlightDetailsService.BUDGET_ID, FlightDetailsService.CALL_COST);

        clock.set(T0.plus(FlightDetailsService.FAILURE_TTL).plusSeconds(1));
        assertThat(service.details("FR4693", DATE)).isEmpty();   // after 10 min: asked again
        verify(budgets, times(2)).tryCharge(FlightDetailsService.BUDGET_ID, FlightDetailsService.CALL_COST);
        server.verify();
    }

    @Test
    void aSpentBudgetIsNotCachedAsAFailure() throws IOException {
        when(budgets.tryCharge(FlightDetailsService.BUDGET_ID, FlightDetailsService.CALL_COST)).thenReturn(false, true);
        answer("details-normal.json");
        FlightDetailsService service = service();

        assertThat(service.details("FR4693", DATE)).isEmpty();      // out of budget, no call
        assertThat(service.details("FR4693", DATE)).isPresent();    // budget back: asked at once
        server.verify();
    }

    @Test
    void aFailedCallServesTheCachedAnswer() throws IOException {
        answer("details-normal.json");
        server.expect(once(), requestTo(URL)).andRespond(withStatus(HttpStatus.SERVICE_UNAVAILABLE));
        FlightDetailsService service = service();

        service.details("FR4693", DATE);
        clock.set(T0.plus(Duration.ofHours(7))); // a refresh was due

        assertThat(service.details("FR4693", DATE)).isPresent();
        server.verify();
    }

    @Test
    void anEmptyAnswerIsCachedAndReportedAsNone() throws IOException {
        answer("details-empty.json");
        FlightDetailsService service = service();

        assertThat(service.details("FR4693", DATE)).isEmpty();
        clock.set(T0.plus(Duration.ofHours(1)));
        assertThat(service.details("FR4693", DATE)).isEmpty();

        server.verify(); // the empty answer is an answer; not fetched again
    }

    @Test
    void a204IsAnEmptyAnswer() throws IOException {
        server.expect(once(), requestTo(URL)).andRespond(withStatus(HttpStatus.NO_CONTENT));

        assertThat(service().details("FR4693", DATE)).isEmpty();
        server.verify();
    }

    @Test
    void aDisabledProviderMakesNoCallAndChargesNothing() {
        AeroDataBoxSettings disabled = new AeroDataBoxSettings(false, "test-key", BASE, "aerodatabox.p.rapidapi.com",
                "Number", false, 30, 180, 0);
        FlightDetailsService service = new FlightDetailsService(disabled, budgets, clock, phases, builder);

        assertThat(service.available()).isFalse();
        assertThat(service.details("FR4693", DATE)).isEmpty();
        verify(budgets, never()).tryCharge(anyString(), anyInt());
    }

    /** A clock a test can move. */
    static final class MutableClock extends Clock {
        private Instant now;

        MutableClock(Instant now) {
            this.now = now;
        }

        void set(Instant now) {
            this.now = now;
        }

        @Override public ZoneId getZone() { return ZoneOffset.UTC; }
        @Override public Clock withZone(ZoneId zone) { return this; }
        @Override public Instant instant() { return now; }
    }
}
