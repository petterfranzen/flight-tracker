package com.flighttracker.service.live;

import com.flighttracker.dto.FlightStatus;
import com.flighttracker.dto.FlightStatus.State;
import com.flighttracker.service.schedule.ScheduledFlight;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.CsvSource;

import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.time.ZoneOffset;
import java.util.ArrayList;
import java.util.List;

import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.verifyNoInteractions;
import static org.mockito.Mockito.when;

/** Which live aircraft flies a timetable's flight; the timetable speaks only when there is none. */
class PlaneOfFlightTest {

    private static final Instant NOW = Instant.parse("2026-12-29T08:00:00Z");

    private final LiveStateStore live = mock(LiveStateStore.class);
    private final FlightStates states = mock(FlightStates.class);
    private final PlaneOfFlight planes = new PlaneOfFlight(live, states, Clock.fixed(NOW, ZoneOffset.UTC));
    private final List<LiveAircraft> found = new ArrayList<>();

    @BeforeEach
    void setUp() {
        when(live.liveAircraft(any(), any())).thenReturn(found);
    }

    // Minutes from now: dueMin the flight's time, heardMin the last report, downMin when it came down (-: in the air).
    @ParameterizedTest(name = "{0}")
    @CsvSource(nullValues = "-", textBlock = """
            # what                                                 , direction , code, dueMin, heardMin, downMin, airport, state            , linked
            an arrival in the air                                  , arrivals  , SCH , 60    , -1      , -      , -      , IN_AIR           , true
            an arrival silent for hours over the ocean             , arrivals  , SCH , 240   , -200    , -      , -      , QUIET            , true
            an arrival nothing is known of any more                , arrivals  , SCH , 10    , -300    , -      , -      , UNKNOWN          , true
            an arrival on final                                    , arrivals  , SCH , 0     , -20     , -      , ARN    , SHOULD_BE_LANDING, true
            an arrival rolling out while the board says scheduled  , arrivals  , SCH , 5     , -1      , -2     , ARN    , ON_GROUND        , true
            an arrival parked since an hour                        , arrivals  , LAN , -60   , -1      , -62    , ARN    , LANDED           , true
            an arrival taxiing out at the other end                , arrivals  , SCH , 150   , -1      , -90    , LHR    , ON_GROUND        , true
            the day before's arrival parked here since             , arrivals  , SCH , 660   , -1      , -700   , ARN    , ON_GROUND        , false
            the day before's arrival inferred landed               , arrivals  , SCH , 660   , -500    , -      , ARN    , LANDED           , false
            the day before's arrival silent since                  , arrivals  , SCH , 660   , -300    , -      , -      , UNKNOWN          , false
            an arrival silent since it left the gate               , arrivals  , SCH , 60    , -200    , -205   , LHR    , ON_GROUND        , true
            an arrival silent on the ground at an unknown place    , arrivals  , SCH , 60    , -200    , -205   , -      , ON_GROUND        , true
            an arrival on the ground at a stop on the way          , arrivals  , SCH , 240   , -1      , -20    , CPH    , ON_GROUND        , true
            an arrival that came down elsewhere and is silent since, arrivals  , SCH , -180  , -170    , -175   , CPH    , ON_GROUND        , true
            an arrival parked since last night where it leaves from, arrivals  , SCH , 120   , -500    , -505   , LHR    , ON_GROUND        , true
            a long arrival that diverted early and is silent since , arrivals  , DIV , 60    , -400    , -405   , CPH    , ON_GROUND        , true
            a long arrival rerouted early and silent since         , arrivals  , RER , 60    , -400    , -405   , CPH    , ON_GROUND        , true
            the day before's plane silent at an airport elsewhere  , arrivals  , LAN , -135  , -825    , -830   , OSL    , ON_GROUND        , false
            a departure at the gate                                , departures, SCH , 20    , -5      , -400   , ARN    , ON_GROUND        , true
            a departure in the air while the board says scheduled  , departures, SCH , -10   , -1      , -      , -      , IN_AIR           , true
            a departure silent for hours that has left             , departures, DEP , -240  , -200    , -      , -      , QUIET            , true
            a departure that has landed                            , departures, DEP , -180  , -1      , -30    , LHR    , ON_GROUND        , true
            the day before's departure silent since                , departures, SCH , 30    , -200    , -      , -      , UNKNOWN          , false
            the day before's departure parked where it landed      , departures, SCH , 30    , -1      , -600   , LHR    , ON_GROUND        , false
            """)
    void aircraftOfTheFlight(String what, String direction, String code, int dueMin, int heardMin, Integer downMin,
                             String airport, State state, boolean linked) {
        FlightStatus status = plane("cccccc", "baw778", heardMin, downMin, airport, state);
        ScheduledFlight f = flight("BAW778", direction, dueMin, code);

        ScheduledFlight row = planes.addTo(f);

        assertThat(row).isEqualTo(linked ? f.withLive("cccccc", status) : f.withLive(null, FlightStatus.withoutAircraft(!code.equals("SCH"))));
        assertThat(row.airborne()).isEqualTo(linked && state != State.ON_GROUND && state != State.LANDED);
    }

    @ParameterizedTest
    @CsvSource(nullValues = "-", value = {"-,NOT_LEFT", "SCH,NOT_LEFT", "FPL,NOT_LEFT", "SEQ,NOT_LEFT",
            "DEP,UNKNOWN", "ACT,UNKNOWN", "LAN,UNKNOWN", "CAN,UNKNOWN"})
    void withoutAnAircraft_theTimetableSpeaks(String code, State state) {
        ScheduledFlight row = planes.addTo(flight("BAW778", "arrivals", 60, code));
        assertThat(row.flightStatus()).isEqualTo(new FlightStatus(state, null, null));
        assertThat(row.icao24()).isNull();
        assertThat(row.airborne()).isFalse();
    }

    @Test
    void onlyTheExactCallsign_andOneInTheAirBeforeOneOnTheGround() {
        plane("aaaaaa", "BAW7781", -1, null, null, State.IN_AIR);
        plane("bbbbbb", "BAW778", -1, -5, "ARN", State.ON_GROUND);
        plane("cccccc", "BAW778", -3, null, null, State.IN_AIR);
        assertThat(planes.addTo(flight("BAW778", "arrivals", 0, null)).icao24()).isEqualTo("cccccc");
    }

    /** The timetable has IBE265 where the plane sends IBE0265, or the other way round. */
    @ParameterizedTest
    @CsvSource(nullValues = "-", value = {"IBE265,IBE0265,true", "IBE0265,IBE265,true", "ibe265,ibe0265,true", "KAL82,KAL082,true",
            "IBE5SA,IBE05SA,true", "IBE265,IBE2650,false", "IBE265,IBE1265,false", "IBE265,IBS0265,false", "IBE0,IBE000,false",
            "N17,N017,false", "IBE265,-,false"})
    void zerosThatPadTheNumberDoNotMatter(String timetable, String sent, boolean linked) {
        plane("aaaaaa", sent, -1, null, null, State.IN_AIR);
        assertThat(planes.addTo(flight(timetable, "arrivals", 60, "SCH")).icao24()).isEqualTo(linked ? "aaaaaa" : null);
    }

    @Test
    void thePlaneWithTheTimetablesOwnSpellingComesFirst() {
        plane("aaaaaa", "IBE0265", -1, null, null, State.IN_AIR);
        plane("bbbbbb", "IBE265", -5, null, null, State.IN_AIR);
        assertThat(planes.addTo(flight("IBE265", "arrivals", 60, "SCH")).icao24()).isEqualTo("bbbbbb");
        assertThat(planes.addTo(flight("IBE0265", "arrivals", 60, "SCH")).icao24()).isEqualTo("aaaaaa");
    }

    @Test
    void noAircraftIsLookedForFarFromTheFlightsTime_orWithoutACallsign() {
        int far = (int) PlaneOfFlight.MATCH_WINDOW.toMinutes() + 60;
        assertThat(planes.addTo(flight("BAW778", "arrivals", far, "SCH")).icao24()).isNull();
        assertThat(planes.addTo(flight(null, "arrivals", 60, "SCH")).icao24()).isNull();
        verifyNoInteractions(live, states);
    }

    private FlightStatus plane(String icao24, String callsign, int heardMin, Integer downMin, String airport, State state) {
        Instant heard = NOW.plus(Duration.ofMinutes(heardMin));
        LiveAircraft a = new LiveAircraft(1L, icao24, callsign, heard, 59.6, 17.9, null, 100.0, null, null, downMin != null,
                "opensky", downMin == null ? null : NOW.plus(Duration.ofMinutes(downMin)), null, null, null, null);
        FlightStatus status = new FlightStatus(state, airport, heard);
        found.add(a);
        when(states.of(a)).thenReturn(status);
        return status;
    }

    private static ScheduledFlight flight(String callsign, String direction, int dueMin, String code) {
        boolean arrival = direction.equals("arrivals");
        return new ScheduledFlight("BA778", callsign, direction, "ARN", arrival ? "LHR" : "ARN", arrival ? "ARN" : "LHR",
                NOW.plus(Duration.ofMinutes(dueMin)), null, null, null, null, code, null, null, false, null);
    }
}
