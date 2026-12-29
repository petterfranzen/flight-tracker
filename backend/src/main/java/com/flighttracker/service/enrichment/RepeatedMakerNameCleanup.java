package com.flighttracker.service.enrichment;

import com.flighttracker.repository.AircraftRepository;
import com.flighttracker.repository.AircraftRepository.ModelChange;
import com.flighttracker.repository.AppStateRepository;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.boot.context.event.ApplicationReadyEvent;
import org.springframework.context.event.EventListener;
import org.springframework.stereotype.Component;

import java.util.List;
import java.util.regex.Pattern;

/**
 * One-off repair of model names saved with the maker twice ("Boeing BOEING 737-8200") before
 * {@link AdsbdbClient} stopped building them. An aircraft is looked up once, so its row would keep
 * the old name. Runs after start-up, once per database: a key in app_state, written after the last
 * batch, marks it done. If it fails or is cut short, the app runs on and the next start does the rest.
 */
@Component
class RepeatedMakerNameCleanup {

    static final String DONE_KEY = "cleanup:repeated-maker-names";

    /** Rows saved per transaction, so that other writers never wait long for the write lock. */
    static final int BATCH_ROWS = 2_000;

    /** Longer than the 100 ms SQLite sleeps at most between a waiting writer's tries, so each gets one in the gap. */
    private static final long PAUSE_MS = 150;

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
            List<ModelChange> changes = aircraft.findModelChanges(RepeatedMakerNameCleanup::makerOnce);
            int rows = 0;
            for (int from = 0; from < changes.size(); from += BATCH_ROWS) {
                if (from > 0) pause();
                rows += aircraft.applyModelChanges(changes.subList(from, Math.min(from + BATCH_ROWS, changes.size())));
            }
            appState.put(DONE_KEY, String.valueOf(rows));
            log.info("Corrected the repeated maker name on {} aircraft", rows);
        } catch (RuntimeException e) { // an error thrown out of a start-up listener would stop the app
            log.warn("Could not correct repeated maker names, will try at the next start", e);
        }
    }

    /** Leaves the write lock free for a moment. If the app is stopping, ends the run; the next start does the rest. */
    void pause() {
        try {
            Thread.sleep(PAUSE_MS);
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
            throw new IllegalStateException("Stopped between two batches", e);
        }
    }

    /** The name as {@link AdsbdbClient} builds it now: the maker once, in its first spelling. */
    static String makerOnce(String model) {
        return REPEATED.matcher(model).replaceFirst("$1");
    }
}
