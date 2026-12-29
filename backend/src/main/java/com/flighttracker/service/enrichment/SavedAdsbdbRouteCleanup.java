package com.flighttracker.service.enrichment;

import com.flighttracker.repository.AppStateRepository;
import com.flighttracker.repository.CallsignRouteRepository;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.boot.context.event.ApplicationReadyEvent;
import org.springframework.context.event.EventListener;
import org.springframework.stereotype.Component;

/**
 * Removes the routes saved from adsbdb before the switch to VRS standing data.
 * Off unless {@code flighttracker.routes.delete-saved-adsbdb-routes} is true:
 * nothing reads those routes any more, and deleting them can't be undone.
 *
 * <p>Three places held them: the callsign_route table, the aircraft table's
 * legacy route columns, and the two airport codes noted with each landing
 * training row. The rows of the last two stay; only the codes are blanked.
 * The first two get nothing new, so they are cleared at every start while the
 * flag is on. Training rows go on getting codes from the new source, so those
 * are blanked once, marked in app_state.
 */
@Component
class SavedAdsbdbRouteCleanup {

    private static final Logger log = LoggerFactory.getLogger(SavedAdsbdbRouteCleanup.class);

    static final String TRAINING_DONE_KEY = "routes.adsbdb-training-codes-removed";

    private final CallsignRouteRepository repository;
    private final AppStateRepository appState;
    private final boolean enabled;

    SavedAdsbdbRouteCleanup(CallsignRouteRepository repository, AppStateRepository appState,
                            @Value("${flighttracker.routes.delete-saved-adsbdb-routes:false}") boolean enabled) {
        this.repository = repository;
        this.appState = appState;
        this.enabled = enabled;
    }

    @EventListener(ApplicationReadyEvent.class)
    void run() {
        if (!enabled) return;
        try {
            int routes = repository.deleteAll();
            int aircraft = repository.clearAircraftRoutes();
            int training = 0;
            if (appState.get(TRAINING_DONE_KEY).isEmpty()) {
                training = repository.clearTrainingRoutes();
                appState.put(TRAINING_DONE_KEY, "1");
            }
            log.info("Removed saved adsbdb routes: {} callsigns, {} aircraft, {} training rows", routes, aircraft, training);
        } catch (RuntimeException e) {
            // Whatever is left goes at the next start.
            log.warn("Removing the saved adsbdb routes stopped early: {}", e.toString());
        }
    }
}
