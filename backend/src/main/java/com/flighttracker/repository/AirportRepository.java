package com.flighttracker.repository;

import com.flighttracker.model.Airport;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.stereotype.Repository;

import java.util.List;
import java.util.Locale;
import java.util.Optional;
import java.util.Set;
import java.util.stream.Collectors;
import java.util.stream.Stream;

/**
 * Cloud migration A2: JdbcClient + record, replacing the Spring Data JPA
 * repository this used to be.
 */
@Repository
public class AirportRepository {

    private final JdbcClient jdbcClient;

    public AirportRepository(JdbcClient jdbcClient) {
        this.jdbcClient = jdbcClient;
    }

    private static Airport mapRow(java.sql.ResultSet rs, int rowNum) throws java.sql.SQLException {
        return new Airport(
                rs.getString("icao_code"),
                rs.getString("iata_code"),
                rs.getString("name"),
                rs.getString("municipality"),
                rs.getString("country"),
                (Double) rs.getObject("latitude"),
                (Double) rs.getObject("longitude"));
    }

    public List<Airport> findAll() {
        return jdbcClient.sql("SELECT * FROM airport").query(AirportRepository::mapRow).list();
    }

    public Optional<Airport> findById(String icaoCode) {
        return jdbcClient.sql("SELECT * FROM airport WHERE icao_code = :icaoCode")
                .param("icaoCode", icaoCode)
                .query(AirportRepository::mapRow)
                .optional();
    }

    // The map's own airport data (VectorBasemap's WORLD_AIRPORTS, from
    // Natural Earth) keys everything by IATA code, not the icao_code this
    // repository's id normally looks up by — this is what lets the airport
    // dossier resolve a click straight from that code.
    public Optional<Airport> findByIataCode(String iataCode) {
        return jdbcClient.sql("SELECT * FROM airport WHERE iata_code = :iataCode")
                .param("iataCode", iataCode)
                .query(AirportRepository::mapRow)
                .optional();
    }

    /**
     * Resolves an exact IATA code (3 uppercase letters) or ICAO code (4
     * uppercase alphanumerics) to its {@code icao_code}, case-insensitively.
     * Returns empty when no airport holds that exact code — see
     * LiveFlightSearch.byAirport for how this short-circuits the airport
     * pattern match. Also empty for an ICAO code that spells the city of an
     * airport with an IATA code: "Kobe" is the city, not Okeechobee (KOBE).
     */
    public Optional<String> icaoCodeForExactIataOrIcao(String code) {
        return jdbcClient.sql("""
                SELECT icao_code FROM airport
                WHERE UPPER(iata_code) = :code
                   OR (UPPER(icao_code) = :code
                       AND NOT EXISTS (SELECT 1 FROM airport city
                                       WHERE UPPER(city.municipality) = :code
                                         AND city.iata_code IS NOT NULL
                                         AND city.icao_code <> airport.icao_code))
                """)
                .param("code", code.toUpperCase(Locale.ROOT))
                .query(String.class)
                .optional();
    }

    /**
     * ICAO codes of every airport whose ICAO/IATA code, name, municipality
     * or other name (AirportOtherNames) contains {@code needle}, ignoring
     * case and, for text in plain letters, accents — the airport
     * search resolves "Kalmar" to ESMQ once here, then matches live flights
     * against the codes in memory instead of one lookup per flight.
     */
    public Set<String> findIcaoCodesMatching(String needle) {
        return findMatching(needle).stream().map(Airport::icaoCode).collect(Collectors.toSet());
    }

    /**
     * The same airports as {@link #findIcaoCodesMatching}, whole rows. Part of another name counts
     * only when no other airport with an IATA code matches: "Kobe" is not København, but
     * "Gothenb" is Göteborg. An airport whose only match is an ICAO code that spells the city of
     * another one is left out, as in {@link #icaoCodeForExactIataOrIcao}.
     */
    public List<Airport> findMatching(String needle) {
        List<Airport> found = findMatching(needle, AirportOtherNames.icaoCodesNamed(needle));
        boolean airportFound = found.stream().anyMatch(a -> a.iataCode() != null);
        return airportFound ? found : findMatching(needle, AirportOtherNames.icaoCodesNamedLike(needle));
    }

    private List<Airport> findMatching(String needle, Set<String> otherNamed) {
        List<Airport> found = jdbcClient.sql("SELECT * FROM airport WHERE " + MATCHES)
                .param("like", likePattern(needle))
                .param("otherNamed", otherNamed.isEmpty() ? Set.of("") : otherNamed)
                .query(AirportRepository::mapRow)
                .list().stream()
                .filter(a -> otherNamed.contains(a.icaoCode())
                        || AirportOtherNames.contains(a.icaoCode(), needle) || namesContain(a, needle))
                .toList();
        boolean isCity = found.stream().anyMatch(a -> a.iataCode() != null && needle.equalsIgnoreCase(a.municipality()));
        return isCity
                ? found.stream().filter(a -> !needle.equalsIgnoreCase(a.icaoCode()) || namesContain(a, needle)).toList()
                : found;
    }

    private static boolean namesContain(Airport a, String needle) {
        return Stream.of(a.iataCode(), a.name(), a.municipality())
                .anyMatch(field -> field != null && AirportOtherNames.contains(field, needle));
    }

    /** A name with any character outside ASCII is always a candidate; {@link #findMatching} compares it without its accents. */
    private static final String MATCHES = """
            (LOWER(icao_code) LIKE :like ESCAPE '\\'
             OR LOWER(COALESCE(iata_code, '')) LIKE :like ESCAPE '\\'
             OR LOWER(name) LIKE :like ESCAPE '\\'
             OR LOWER(COALESCE(municipality, '')) LIKE :like ESCAPE '\\'
             OR name GLOB '*[^ -~]*' OR municipality GLOB '*[^ -~]*'
             OR icao_code IN (:otherNamed))
            """;

    /**
     * SQLite ignores case for ASCII letters only, so any other character ("Ö") is a wildcard here
     * and {@link #findMatching} compares the whole text itself.
     */
    private static String likePattern(String needle) {
        return "%" + needle.toLowerCase(Locale.ROOT)
                .replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")
                .replaceAll("[^\\x00-\\x7F]", "_") + "%";
    }
}
