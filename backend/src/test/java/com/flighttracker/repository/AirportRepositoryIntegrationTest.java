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
import java.nio.file.Path;
import java.sql.Connection;

import static org.assertj.core.api.Assertions.assertThat;

/** Which airports a search text matches, on a real SQLite file: its LOWER and LIKE know ASCII letters only. */
class AirportRepositoryIntegrationTest {

    @TempDir
    Path tempDir;
    private DataSource dataSource;
    private AirportRepository repository;

    @BeforeEach
    void setUp() throws Exception {
        dataSource = SqliteDataSourceConfig.buildDataSource(tempDir.resolve("airport.db").toString());
        JdbcClient jdbc = JdbcClient.create(dataSource);
        try (Connection c = dataSource.getConnection()) {
            ScriptUtils.executeSqlScript(c, new ClassPathResource("schema.sql"));
        }
        repository = new AirportRepository(jdbc);
        String insert = "INSERT INTO airport (icao_code, iata_code, name, municipality) VALUES (?, ?, ?, ?)";
        jdbc.sql(insert).params("ESOE", "ORB", "Örebro Airport", "Örebro").update();
        jdbc.sql(insert).params("ESXY", null, "Abrebro_1 Strip", null).update();
        jdbc.sql(insert).params("ESGG", "GOT", "Göteborg-Landvetter Airport", "Göteborg").update();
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
    void likeWildcardsAreOrdinaryCharacters() {
        assertThat(repository.findMatching("%")).isEmpty();
        assertThat(repository.findMatching("o_1")).extracting(Airport::icaoCode).containsExactly("ESXY");
        assertThat(repository.findMatching("ö_")).isEmpty();
    }
}
