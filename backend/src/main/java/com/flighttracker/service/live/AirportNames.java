package com.flighttracker.service.live;

import com.flighttracker.model.Airport;
import com.flighttracker.repository.AirportRepository;

import java.util.HashMap;
import java.util.Map;
import java.util.Optional;

/** IATA codes and names from the airport reference table, each airport read once per response. */
class AirportNames {

    private final AirportRepository airportRepository;
    private final Map<String, Optional<Airport>> byIcao = new HashMap<>();

    AirportNames(AirportRepository airportRepository) {
        this.airportRepository = airportRepository;
    }

    String iata(String icao) {
        return find(icao).map(Airport::iataCode).orElse(null);
    }

    /** The route's own name when it has one, else the table's. */
    String name(String icao, String routeName) {
        return routeName != null ? routeName : find(icao).map(Airport::name).orElse(null);
    }

    private Optional<Airport> find(String icao) {
        return icao == null ? Optional.empty() : byIcao.computeIfAbsent(icao, airportRepository::findById);
    }
}
