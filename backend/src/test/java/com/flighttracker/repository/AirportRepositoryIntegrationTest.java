package com.flighttracker.repository;

import com.flighttracker.config.SqliteDataSourceConfig;
import com.flighttracker.model.Airport;
import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;
import org.springframework.core.io.ClassPathResource;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.jdbc.datasource.init.ScriptUtils;

import javax.sql.DataSource;
import java.io.Closeable;
import java.nio.charset.StandardCharsets;
import java.nio.file.Path;
import java.sql.Connection;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.stream.Collectors;
import java.util.stream.Stream;

import static org.assertj.core.api.Assertions.assertThat;

/** Which airports a search text matches, on a real SQLite file: its LOWER and LIKE know ASCII letters only. */
class AirportRepositoryIntegrationTest {

    @TempDir
    Path tempDir;
    private DataSource dataSource;
    private JdbcClient jdbc;
    private AirportRepository repository;

    @BeforeEach
    void setUp() throws Exception {
        dataSource = SqliteDataSourceConfig.buildDataSource(tempDir.resolve("airport.db").toString());
        jdbc = JdbcClient.create(dataSource);
        try (Connection c = dataSource.getConnection()) {
            ScriptUtils.executeSqlScript(c, new ClassPathResource("schema.sql"));
        }
        repository = new AirportRepository(jdbc);
        insert("ESOE", "ORB", "Örebro Airport", "Örebro");
        insert("ESXY", null, "Abrebro_1 Strip", null);
        insert("ESGG", "GOT", "Göteborg-Landvetter Airport", "Göteborg");
    }

    @AfterEach
    void tearDown() throws Exception {
        if (dataSource instanceof Closeable c) c.close();
    }

    @Test
    void ignoresCaseInAnyLetter_andMatchesNoOtherLetterInItsPlace() {
        for (String text : new String[] {"Örebro", "örebro", "ÖREBRO", "orb", "esoe"}) {
            assertThat(repository.findMatching(text)).as(text).extracting(Airport::icaoCode).containsExactly("ESOE");
            assertThat(repository.findIcaoCodesMatching(text)).as(text).containsExactly("ESOE");
        }
        assertThat(repository.findMatching("göte")).extracting(Airport::icaoCode).containsExactly("ESGG");
    }

    @Test
    void plainLettersMatchAccentedOnes_andOtherNamesTheirAirport() {
        for (String text : new String[] {"gothenburg", "Gothen", "goteborg", "GÖTEBORG"}) {
            assertThat(repository.findIcaoCodesMatching(text)).as(text).containsExactly("ESGG");
        }
        assertThat(repository.findIcaoCodesMatching("orebro")).containsExactly("ESOE");
    }

    @Test
    void anIcaoCodeThatSpellsAnotherAirportsCityIsTheCity() {
        insert("KOBE", null, "Okeechobee County Airport", "Okeechobee");
        assertThat(repository.icaoCodeForExactIataOrIcao("kobe")).contains("KOBE");

        insert("RJBE", "UKB", "Kobe Airport", "Kobe");
        assertThat(repository.icaoCodeForExactIataOrIcao("kobe")).isEmpty();
        assertThat(repository.icaoCodeForExactIataOrIcao("rjbe")).contains("RJBE");
        assertThat(repository.icaoCodeForExactIataOrIcao("ukb")).contains("RJBE");
        for (String text : new String[] {"kobe", "KOBE"}) {
            assertThat(repository.findIcaoCodesMatching(text)).as(text).containsExactly("RJBE");
        }
        assertThat(repository.findIcaoCodesMatching("kob")).containsExactlyInAnyOrder("KOBE", "RJBE");
    }

    @Test
    void oneWordOfALongerOtherNameIsNotThatAirport() {
        insert("TJSJ", "SJU", "Luis Munoz Marin International Airport", "San Juan");
        insert("LPPR", "OPO", "Francisco de Sá Carneiro Airport", "Porto");
        insert("EDDM", "MUC", "Munich Airport", "Munich");
        insert("LFMN", "NCE", "Nice-Côte d'Azur Airport", "Nice");
        assertThat(repository.findIcaoCodesMatching("porto")).containsExactly("LPPR");
        assertThat(repository.findIcaoCodesMatching("porto rico")).containsExactly("TJSJ");
        assertThat(repository.findIcaoCodesMatching("monaco")).containsExactly("LFMN");
        assertThat(repository.findIcaoCodesMatching("munchen")).containsExactly("EDDM");
    }

    @Test
    void aCityIsNotAnotherAirportsHalfTypedOtherName() {
        insert("EKCH", "CPH", "Copenhagen Kastrup Airport", "Copenhagen");
        assertThat(repository.findIcaoCodesMatching("kobe")).as("København").containsExactly("EKCH");

        insert("RJBE", "UKB", "Kobe Airport", "Kobe");
        assertThat(repository.findIcaoCodesMatching("kobe")).containsExactly("RJBE");
        assertThat(repository.findIcaoCodesMatching("kobenhavn")).containsExactly("EKCH");
    }

    @Test
    void anAirportWhoseCodeIsItsOwnCityIsStillFoundByIt() {
        insert("WICK", "WIC", "Wick Airport", "Wick");
        assertThat(repository.icaoCodeForExactIataOrIcao("wick")).contains("WICK");
    }

    /** Every line names an airport the seed file has, and none of its names is a code. */
    @Test
    void theOtherNamesFileFitsTheSeededAirports() throws Exception {
        List<String[]> airports = lines("airports.tsv");
        Set<String> icao = airports.stream().map(f -> f[0]).collect(Collectors.toSet());
        Set<String> codes = airports.stream().flatMap(f -> Stream.of(f[0], f[1])).collect(Collectors.toSet());
        assertThat(lines("airport-other-names.tsv")).isNotEmpty().allSatisfy(f -> {
            assertThat(f).hasSize(2);
            assertThat(icao).contains(f[0]);
            assertThat(f[1].split("\\|")).allSatisfy(name -> {
                assertThat(name).isNotBlank().isEqualTo(name.strip());
                assertThat(codes).doesNotContain(name.toUpperCase(Locale.ROOT));
            });
        });
    }

    /** Every line names an airport the sheet can open: with an IATA code and a position. */
    @Test
    void theMainCitiesFileFitsTheSeededAirports() throws Exception {
        Map<String, String[]> airports = lines("airports.tsv").stream()
                .collect(Collectors.toMap(f -> f[0], f -> f));
        assertThat(lines("airport-main-cities.tsv")).isNotEmpty().allSatisfy(f -> {
            assertThat(f).hasSize(2);
            assertThat(AirportOtherNames.mainAirportOf(f[0])).contains(f[1]);
            assertThat(airports).containsKey(f[1]);
            assertThat(airports.get(f[1])[1]).isNotBlank();
            assertThat(airports.get(f[1])).hasSizeGreaterThanOrEqualTo(7);
        });
    }

    private static List<String[]> lines(String file) throws Exception {
        return new ClassPathResource(file).getContentAsString(StandardCharsets.UTF_8)
                .lines().skip(1).map(line -> line.split("\t")).toList();
    }

    private void insert(String icao, String iata, String name, String city) {
        jdbc.sql("INSERT INTO airport (icao_code, iata_code, name, municipality) VALUES (?, ?, ?, ?)")
                .params(icao, iata, name, city).update();
    }

    @Test
    void likeWildcardsAreOrdinaryCharacters() {
        assertThat(repository.findMatching("%")).isEmpty();
        assertThat(repository.findMatching("o_1")).extracting(Airport::icaoCode).containsExactly("ESXY");
        assertThat(repository.findMatching("ö_")).isEmpty();
    }
}
