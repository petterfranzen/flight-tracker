package com.flighttracker.service.live;

import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.Arguments;
import org.junit.jupiter.params.provider.CsvSource;
import org.junit.jupiter.params.provider.MethodSource;
import org.junit.jupiter.params.provider.ValueSource;
import org.springframework.core.io.ClassPathResource;

import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.stream.Collectors;
import java.util.stream.Stream;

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
            B738,            Boeing 737NG 8AS/W
            B739,            Boeing 737NG 924/ER/W
            737-900ER,       Boeing 737NG 924/ER/W
            737-700,         Boeing 737NG 76N/W
            737NG,           Boeing 737NG 8AS/W
            737NG,           Boeing 737 7H4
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
            B738,       Boeing 737NG 76N/W
            737 MAX,    Boeing 737NG 8AS/W
            737NG,      Boeing 737MAX 8
            737NG,      Boeing 737-8200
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

    /** 15 common types, each asked for in three ways, under the names the planes are kept by. */
    @ParameterizedTest
    @CsvSource(delimiter = '|', textBlock = """
            A380-800, A380 800, Airbus A380-800      | Airbus A380 861; Airbus A380 841; Airbus A380 842; Airbus A380-800
            737-800, B737-800, Boeing 737 800        | Boeing 737 8JP; Boeing 737-86N; Boeing 737 8AS; Boeing 737-8K5(WL); Boeing 737-800
            737-700, B737-700, Boeing 737-700        | Boeing 737 7H4; Boeing 737-76N; Boeing 737-700
            737-900ER, B737-900ER, Boeing 737 900ER  | Boeing 737 990ER; Boeing 737-9GPER; Boeing 737-900ER
            747-400, B747-400, Boeing 747 400        | Boeing 747 4H6; Boeing 747 4R7F; Boeing 747 436; Boeing 747 47UF; Boeing 747-446F(SCD)
            757-200, B757-200, Boeing 757 200        | Boeing 757 2Q8; Boeing 757 236; Boeing 757-224; Boeing 757 24APF
            767-300ER, B767-300ER, Boeing 767 300ER  | Boeing 767 332ER; Boeing 767-3Z9ER; Boeing 767 300ER
            777-200ER, B777-200ER, Boeing 777 200ER  | Boeing 777 222ER; Boeing 777-2H6ER; Boeing 777-236(ER)
            777-300ER, B777-300ER, Boeing 777 300ER  | Boeing 777 31HER; Boeing 777 3DZER; Boeing 777-336ER; Boeing 777-300ER
            787-9, 787-900, Boeing 787-9             | Boeing 787 9; Boeing 787-9 Dreamliner
            A319-100, A319 100, Airbus A319-100      | Airbus A319 111; Airbus A319-132; Airbus A319-100
            A320-200, A320 200, Airbus A320-200      | Airbus A320 232; Airbus A320 214; Airbus A320-214(WL); Airbus A320-200
            A321-200, A321 200, Airbus A321-200      | Airbus A321 231; Airbus A321-211; Airbus A321 200
            A330-300, A330 300, Airbus A330-300      | Airbus A330 343; Airbus A330-302; Airbus A330 343E; Airbus A330-300
            A350-900, A350 900, Airbus A350-900      | Airbus A350 941; Airbus A350-941; Airbus A350-900
            """)
    void aVariant_howeverItIsWritten_findsEveryNameItIsKeptBy(String texts, String models) {
        for (String text : texts.split(", ")) {
            for (String model : models.split("; ")) {
                assertThat(matches(text, model)).as("%s finds %s", text, model).isTrue();
            }
        }
    }

    @ParameterizedTest
    @CsvSource(textBlock = """
            A320-200N,    Airbus A320 251N
            A320-200neo,  Airbus A320-251N
            A330-900neo,  Airbus A330 941
            A330-200F,    Airbus A330 243F
            A350-1000,    Airbus A350 1041
            A300-600,     Airbus A300 B4 622R
            A300-600F,    Airbus A300F4-605R
            A220-300,     Bombardier BD-500-1A11
            CS100,        Bombardier BD-500-1A10
            737-80,       Boeing 737 8JP
            737-10,       Boeing 737-10
            Boeing 737-8, Boeing 737-8
            Boeing 737-8, Boeing 737 MAX 8
            737-8,        Boeing 737-8200
            737-7,        Boeing 737-7
            737-9,        Boeing 737 9 MAX
            737 MAX 8,    Boeing 737 8
            737 MAX,      Boeing 737-9
            737-8200,     Boeing 737 MAX 8-200
            747-400F,     Boeing 747 4R7F
            747-8F,       Boeing 747 87UF
            747-8i,       Boeing 747 830
            747-800,      Boeing 747 8F
            777-200LR,    Boeing 777 2DZLR
            777-200F,     Boeing 777 F1H
            787-10,       Boeing 787 10
            E190-E2,      Embraer ERJ 190-300 STD
            E195-E2,      Embraer ERJ 190-400 STD
            CRJ900,       Bombardier CL-600-2D24
            CRJ-700,      Bombardier CL-600-2C10
            DHC-8-400,    De Havilland Canada DHC-8-402Q
            ATR 72-600,   ATR 72 212A
            """)
    void otherVariantsAndHalfTypedOnes(String text, String model) {
        assertThat(matches(text, model)).isTrue();
    }

    @ParameterizedTest
    @CsvSource(textBlock = """
            737-800,    Boeing 737-8200
            737-800,    Boeing 737 8 MAX
            737-800,    Boeing 737 MAX 8
            737-800,    Boeing 737 7H4
            737 MAX,    Boeing 737 8JP
            Boeing 737-8, Boeing 737 8JP
            737-8,      Boeing 737-800
            737-8,      Boeing 737NG 8AS/W
            737-8,      Boeing 737-9
            737-7,      Boeing 737 7H4
            737-9,      Boeing 737NG 924/ER/W
            747-400,    Boeing 747 8F
            747-400F,   Boeing 747 4H6
            747-8i,     Boeing 747 87UF
            777-300ER,  Boeing 777 222ER
            777-300ER,  Boeing 777 3D7
            777-200LR,  Boeing 777 222ER
            787-9,      Boeing 787 8
            A320-200,   Airbus A320 251N
            A320-200N,  Airbus A320 232
            A321-200,   Airbus A320 232
            A330-300,   Airbus A330 243
            A350-900,   Airbus A350 1041
            A350-1000,  Airbus A350 941
            A220-300,   Bombardier BD-500-1A10
            CRJ900,     Bombardier CL-600-2B19
            """)
    void aVariantIsNotItsSister(String text, String model) {
        assertThat(matches(text, model)).isFalse();
    }

    /** The names adsbdb really gives (adsbdb-type-names.tsv), so the spellings here aren't guesses. */
    @ParameterizedTest
    @MethodSource("variantsInTheField")
    void aVariantFindsAllItsNamesInTheField_andNoneOfItsSisters(String variant, Set<String> own, Set<String> all) {
        for (String text : List.of(variant, variant.replace('-', ' '), AircraftTypes.compact(variant))) {
            assertThat(all.stream().filter(model -> matches(text, model))).as(text).containsExactlyInAnyOrderElementsOf(own);
        }
    }

    /** Typed as the app shows it, and without the maker. */
    @ParameterizedTest
    @MethodSource("namesInTheField")
    void aNameFindsItself(String model) {
        assertThat(matches(model, model)).isTrue();
        assertThat(matches(model.toLowerCase(Locale.ROOT), model)).isTrue();
        assertThat(matches(model.substring(model.indexOf(' ') + 1), model)).isTrue();
    }

    static Stream<String> namesInTheField() throws IOException {
        return Stream.concat(
                variantsInTheField().map(a -> (Set<?>) a.get()[2]).limit(1).flatMap(Set::stream).map(String.class::cast),
                Stream.of("Boeing 737NG 8AS/W", "Boeing 737NG 84PBCF/W", "Bombardier CRJ 900 LR NG", "Airbus A321 231(P2F)", "Embraer EMB-175 LR"));
    }

    static Stream<Arguments> variantsInTheField() throws IOException {
        Map<String, Set<String>> byVariant = new LinkedHashMap<>();
        for (String line : new ClassPathResource("adsbdb-type-names.tsv").getContentAsString(StandardCharsets.UTF_8).lines().toList()) {
            if (line.startsWith("#")) continue;
            String[] cells = line.split("\t");
            byVariant.put(cells[0], Set.of(cells[1].split("; ")));
        }
        Set<String> all = byVariant.values().stream().flatMap(Set::stream).collect(Collectors.toSet());
        return byVariant.entrySet().stream().filter(e -> !e.getKey().equals("-")).map(e -> Arguments.of(e.getKey(), e.getValue(), all));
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
