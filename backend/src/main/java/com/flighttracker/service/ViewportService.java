package com.flighttracker.service;

import com.flighttracker.dto.Bounds;
import org.springframework.stereotype.Service;

import java.util.concurrent.atomic.AtomicReference;

/**
 * Shared "which lat/lon box is currently on someone's screen" state.
 *
 * Cloud migration A1 (PLAN.md §6 item 6): this used to be backed by the
 * viewport_state table because OpenSkyAgent's hot poll (needing to know
 * what to poll) ran in a separate "agent" container from FlightController
 * (where the frontend's viewport reports land). Now that both live in the
 * same process, a plain AtomicReference does the job — no restart-survival
 * requirement here (a fresh process falling back to DEFAULT until the next
 * report is exactly the original single-process behaviour, before the
 * multi-container split ever added a database in the middle). report()
 * used to be @Async specifically to get a slow DB commit off the request
 * thread (see the old javadoc: a real NAS I/O contention case, 20+ second
 * commits under heavy sweep load); an AtomicReference.set() has no I/O to
 * wait on, so that whole concern — and the dedicated executor
 * (ViewportAsyncConfig) it needed — is gone too.
 *
 * Same single-shared-value model as before: one map, one viewer at a time,
 * not a per-session/per-connection viewport.
 */
@Service
public class ViewportService {

    private static final Bounds DEFAULT = new Bounds(54.0, 66.0, 10.0, 25.0);

    /**
     * How far past the view the live feed follows a plane. Without it a plane
     * that leaves the view is never reported again, and every map keeps it
     * drawn just inside the edge until its next /live reconcile. One 18 s poll
     * step of a fast jet (about 5.5 km) plus half a marker at the lowest zoom
     * that shows live planes, so its last report puts it out of sight.
     */
    static final double EDGE_BAND_KM = 10;

    /**
     * OpenSky charges a states/all call by the area of its box in square
     * degrees: 1 credit up to 25, 2 up to 100, 3 up to 400, 4 above (see
     * https://openskynetwork.github.io/opensky-api/rest.html).
     */
    private static final double[] CREDIT_TIER_LIMITS_SQ_DEG = {25, 100, 400};

    private final AtomicReference<Bounds> current = new AtomicReference<>(DEFAULT);

    /** Called from FlightController whenever a client reports its current map viewport (GET /api/flights/live with bbox params). */
    public void report(Bounds bounds) {
        current.set(bounds);
    }

    public Bounds current() {
        return current.get();
    }

    /**
     * What the hot poll fetches and the WebSocket feed passes on: the view plus
     * EDGE_BAND_KM. Just the view when the band would make the poll cost more
     * credits, or when the view is over 400 square degrees, where 10 km is
     * nothing (so the hot poll's own size limit is unaffected).
     */
    public Bounds feedArea() {
        Bounds view = current.get();
        Bounds padded = view.paddedKm(EDGE_BAND_KM);
        for (double limit : CREDIT_TIER_LIMITS_SQ_DEG) {
            if (view.areaSqDeg() <= limit) return padded.areaSqDeg() < limit ? padded : view;
        }
        return view;
    }
}
