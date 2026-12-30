package com.flighttracker.service.enrichment;

import org.springframework.beans.factory.annotation.Value;
import org.springframework.scheduling.annotation.Scheduled;
import org.springframework.stereotype.Component;

import java.io.IOException;
import java.io.InputStream;
import java.time.Clock;
import java.time.Duration;

/**
 * Keeps the VRS standing-data routes file (CC0 1.0,
 * github.com/vradarserver/standing-data, through the mirror
 * github.com/adsblol/vrs-standing-data) up to date and gives it to
 * {@link CallsignRouteService}. One request a day, and only a changed file is
 * sent (about 5 MB).
 */
@Component
public class RouteFileUpdater extends DataFileUpdater<RouteBook> {

    static final String FILE_NAME = "vrs-routes.csv.gz";
    static final Duration CHECK_EVERY = Duration.ofHours(24);

    private final CallsignRouteService routeService;

    public RouteFileUpdater(CallsignRouteService routeService, Clock clock,
                            @Value("${flighttracker.db-path:./data/flighttracker.db}") String dbPath,
                            @Value("${flighttracker.routes.url}") String url,
                            @Value("${flighttracker.routes.download-enabled:true}") boolean downloadEnabled,
                            @Value("${flighttracker.routes.min-routes:300000}") int minRoutes) {
        super("callsign routes", clock, dbPath, FILE_NAME, url, CHECK_EVERY, downloadEnabled, minRoutes);
        this.routeService = routeService;
    }

    @Scheduled(fixedDelayString = "${flighttracker.routes.tick-ms:60000}")
    void tick() {
        runIfDue();
    }

    @Override
    RouteBook read(InputStream packed) throws IOException {
        return RouteBook.read(packed);
    }

    @Override
    int size(RouteBook book) {
        return book.size();
    }

    @Override
    int skipped(RouteBook book) {
        return book.skipped();
    }

    @Override
    int currentSize() {
        return routeService.size();
    }

    @Override
    void use(RouteBook book) {
        routeService.use(book);
    }
}
