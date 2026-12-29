package com.flighttracker.service.enrichment;

import com.flighttracker.repository.AircraftRepository;
import com.flighttracker.repository.AppStateRepository;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.boot.context.event.ApplicationReadyEvent;
import org.springframework.context.event.EventListener;
import org.springframework.dao.DataAccessException;
import org.springframework.stereotype.Component;

import java.util.regex.Pattern;

/**
 * One-off repair of model names saved with the maker twice ("Boeing BOEING 737-8200") before
 * {@link AdsbdbClient} stopped building them. An aircraft is looked up once, so its row would keep
 * the old name. Runs after start-up, once per database: a key in app_state marks it done. If it
 * fails, the app runs on and the next start tries again.
 */
@Component
class RepeatedMakerNameCleanup {

    static final String DONE_KEY = "cleanup:repeated-maker-names";

    /** The name's first words, then the same words again as whole words. */
    private static final Pattern REPEATED = Pattern.compile("(?iu)^(\\S.*?) \\1(?![\\p{L}\\p{Nd}])");

    private static final Logger log = LoggerFactory.getLogger(RepeatedMakerNameCleanup.class);

    private final AircraftRepository aircraft;
    private final AppStateRepository appState;

    RepeatedMakerNameCleanup(AircraftRepository aircraft, AppStateRepository appState) {
        this.aircraft = aircraft;
        this.appState = appState;
    }

    @EventListener(ApplicationReadyEvent.class)
    void run() {
        try {
            if (appState.get(DONE_KEY).isPresent()) return;
            int rows = aircraft.applyModelChanges(aircraft.findModelChanges(RepeatedMakerNameCleanup::makerOnce));
            appState.put(DONE_KEY, String.valueOf(rows));
            log.info("Corrected the repeated maker name on {} aircraft", rows);
        } catch (DataAccessException e) {
            log.warn("Could not correct repeated maker names, will try at the next start", e);
        }
    }

    /** The name as {@link AdsbdbClient} builds it now: the maker once, in its first spelling. */
    static String makerOnce(String model) {
        return REPEATED.matcher(model).replaceFirst("$1");
    }
}
