package com.flighttracker.service.live;

import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.CsvSource;
import org.junit.jupiter.params.provider.ValueSource;

import static org.assertj.core.api.Assertions.assertThat;

class AircraftTypesTest {

    @ParameterizedTest
    @CsvSource(textBlock = """
            A380,            Airbus A380 861
            a380-800,        Airbus A380-800
            airbus a380,     Airbus A380 861
            superjumbo,      Airbus A380 861
            A388,            Airbus A380 861
            747,             Boeing 747 436
            B747,            Boeing 747-8F
            Boeing 747,      Boeing 747 436
            Jumbo jet,       Boeing 747 436
            B744,            Boeing 747 436
            Dreamliner,      Boeing 787-9 Dreamliner
            Boeing Dreamliner, Boeing 787 9
            dreamliner,      Boeing 787 8
            B78X,            Boeing 787-10
            737 MAX,         Boeing 737 MAX 8
            737 MAX,         Boeing 737-8200
            max 8,           Boeing 737-8 MAX
            B38M,            Boeing 737-8200
            B738,            Boeing 737-86N
            B77W,            Boeing 777 3DZER
            320,             Airbus Industrie A320-251N
            Airbus A320,     Airbus Industrie A320-251N
            A320neo,         Airbus Industrie A320-251N
            A20N,            Airbus A320neo
            A21N,            Airbus A321 271NX
            A330neo,         Airbus A330 941
            A333,            Airbus A330-343
            A359,            Airbus A350-941
            A350-1000,       Airbus A350-1000
            A35K,            Airbus A350-1041
            A220,            Airbus A220-300
            BCS3,            Bombardier BD-500-1A11
            E190,            Embraer ERJ 190-100 STD
            Embraer 190,     Embraer ERJ190-100 LR
            E195,            Embraer ERJ 190-200 LR
            E75L,            Embraer ERJ 170-200 LR
            Dash 8,          De Havilland Canada DHC-8-402Q
            DHC-8,           Bombardier DHC-8-402
            Q400,            Bombardier DHC-8-402
            ATR 72,          ATR 72-600
            AT76,            Avions de Transport Regional ATR72-212A
            A38,             Airbus A380 861
            Cessna,          Cessna 172S Skyhawk
            """)
    void aNameMeansTheModel(String text, String model) {
        assertThat(matches(text, model)).isTrue();
    }

    @ParameterizedTest
    @CsvSource(textBlock = """
            A380,       Airbus A330 343
            737,        Boeing 747 436
            737 MAX,    Boeing 737-86N
            B738,       Boeing 737-8200
            B738,       Boeing 737 7H4
            A320neo,    Airbus A320 214
            A320,       Airbus A321 231
            320,        Bombardier CL-600-2B19 1320
            E190,       Embraer ERJ 170-100
            B77W,       Boeing 777 222ER
            BA784,      Boeing 787 8
            reamliner,  Boeing 787-9 Dreamliner
            """)
    void andNotAnother(String text, String model) {
        assertThat(matches(text, model)).isFalse();
    }

    /** "200" would be half of all planes, and is far more often the number of a flight. */
    @ParameterizedTest
    @ValueSource(strings = {"200", "800", "784", "1", "A3", "", "%", "(?"})
    void numbersAndScrapsNameNoType(String text) {
        assertThat(AircraftTypes.matching(text)).isEmpty();
    }

    private static boolean matches(String text, String model) {
        return AircraftTypes.matching(text).orElseThrow().test(model);
    }
}
