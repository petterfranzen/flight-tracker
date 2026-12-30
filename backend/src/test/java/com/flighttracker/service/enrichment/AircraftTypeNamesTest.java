package com.flighttracker.service.enrichment;

import com.flighttracker.service.live.AircraftTypes;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.CsvSource;

import static org.assertj.core.api.Assertions.assertThat;

class AircraftTypeNamesTest {

    @ParameterizedTest
    @CsvSource(nullValues = "-", delimiter = '|', value = {
            // The file's own name, when it names the maker and agrees with the code.
            "B738 | Boeing 737-8AS            | Boeing 737-8AS",
            "A20N | Airbus A320-251N          | Airbus A320-251N",
            "A388 | Airbus A380-861           | Airbus A380-861",
            // No maker, broken, too long, or another type: our name for the code.
            "B738 | 737-823                   | Boeing 737-800",
            "A20N | ''                        | Airbus A320neo",
            "A20N | -                         | Airbus A320neo",
            "A20N | Airbus A320-214           | Airbus A320neo",
            "B77W | Boeing 777-300            | Boeing 777-300ER",
            "PC12 | Pilatus PC-12--47E        | Pilatus PC-12",
            "AT76 | Avions de Transport Regional ATR 72 600 | ATR 72-600",
            "GND  | Volvo truck               | Ground vehicle",
            // A code we have no name for.
            "Q1Q1 | Rutan Quickie             | Rutan Quickie",
            "Q1Q1 | QUICKIE                   | Q1Q1",
            "Q1Q1 | ''                        | Q1Q1",
            // No code at all.
            "-    | Rutan Quickie             | Rutan Quickie",
            "-    | 172M                      | -"})
    void showsTheBestNameThereIs(String code, String longName, String shown) {
        assertThat(AircraftTypeNames.shown(code, longName)).isEqualTo(shown);
    }

    @ParameterizedTest
    @CsvSource(nullValues = "-", value = {"A20N,A20N", "'',-", "ZZZZ,-", "a20n,-", "A20NX,-", "-,-"})
    void aCodeIsTwoToFourCapitalsOrDigits(String code, String used) {
        assertThat(AircraftTypeNames.code(code)).isEqualTo(used);
    }

    @Test
    void everyNameIsFoundWhenTypedAsShown() {
        assertThat(AircraftTypeNames.all()).hasSizeGreaterThan(400).allSatisfy((code, name) -> {
            assertThat(AircraftTypeNames.code(code)).isEqualTo(code);
            assertThat(AircraftTypes.matching(name)).as(name).hasValueSatisfying(p -> assertThat(p.test(name)).isTrue());
        });
    }

    /** Each code people type and we name: its name must answer to it, as the names from adsbdb do. */
    @ParameterizedTest
    @CsvSource({"A20N,A320", "A20N,A320neo", "A21N,A321", "A19N,A319neo", "A388,A380", "A388,A380-800", "A339,A330", "A339,A330neo",
            "A339,A330-900", "A332,A330-200", "A35K,A350", "A35K,A350-1000", "A359,A350-900", "A346,A340-600", "A306,A300-600",
            "BCS1,A220", "BCS1,A220-100", "BCS3,A220-300", "BCS3,CSeries", "B744,747", "B744,747-400", "B744,Jumbo", "B748,747",
            "B748,747-8", "B738,737", "B738,737-800", "B738,737NG", "B38M,737", "B38M,737 MAX", "B38M,737 MAX 8", "B38M,B38M", "B39M,MAX 9",
            "B77W,777", "B77W,777-300ER", "B77L,777-200LR", "B788,Dreamliner", "B789,787-9", "B78X,787-10", "B752,757", "B763,767-300",
            "E75L,E175", "E75S,E175", "E190,E190", "E195,Embraer 195", "E290,E190-E2", "E295,E195-E2", "E145,E145", "E135,ERJ135",
            "CRJ2,CRJ", "CRJ9,CRJ900", "CRJX,CRJ1000", "DH8D,Q400", "DH8D,Dash 8", "AT76,ATR 72", "AT76,ATR72-600", "AT75,ATR 72-500", "AT45,ATR 42",
            "B712,717", "MD11,MD-11", "C130,Hercules", "SR22,SR22", "PC12,PC-12", "R44,Robinson"})
    void aNameAnswersToWhatPeopleType(String code, String text) {
        String name = AircraftTypeNames.all().get(code);
        assertThat(AircraftTypes.matching(text)).hasValueSatisfying(p -> assertThat(p.test(name)).as("%s finds %s", text, name).isTrue());
    }

    @ParameterizedTest
    @CsvSource({"A20N,A320-200", "B38M,737-800", "B738,737 MAX", "B738,737-700", "A332,A330neo", "A359,A350-1000", "B744,747-8",
            "B77W,777-200", "B788,787-9", "E190,E195", "E190,E190-E2", "AT45,ATR 72", "BCS1,A220-300"})
    void aNameDoesNotAnswerToAnotherVariant(String code, String text) {
        String name = AircraftTypeNames.all().get(code);
        assertThat(AircraftTypes.matching(text).filter(p -> p.test(name))).as("%s finds %s", text, name).isEmpty();
    }
}
