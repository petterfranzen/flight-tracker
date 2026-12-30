package com.flighttracker.dto;

import com.fasterxml.jackson.annotation.JsonInclude;

import java.time.Instant;

/**
 * GET /api/health's body — cloud migration A1, PLAN.md §6 item 11.
 * version is the 40-char git SHA CI passes to the build
 * (-Dgit.sha=$GITHUB_SHA, read back out via Spring Boot's BuildProperties);
 * deploy.sh polls this endpoint and waits for exactly that value before
 * considering a deploy healthy, so it must be the full SHA, not a short
 * one. "dev" when no build-info was generated (a local/backend-only build
 * with no -Dgit.sha, e.g. this repo's own `mvn verify`).
 *
 * lastSweepAt is the last sweep that actually wrote rows — a skipped or
 * empty cycle no longer advances it (see SweepHealthTracker). lastSweepRows
 * is how many rows that sweep wrote; skippedSweeps counts the consecutive
 * completed cycles since then that wrote nothing. Together they make "the
 * data is N minutes old" answerable instead of a lone timestamp that used
 * to move whether or not anything arrived. Additive fields on an
 * additive-only endpoint.
 *
 * backups is there only when the server's backup job has left a readable
 * status file (see BackupStatusReader).
 */
public record HealthStatus(String status, String version, String db, Instant lastSweepAt,
                            int lastSweepRows, int skippedSweeps,
                            @JsonInclude(JsonInclude.Include.NON_NULL) BackupTimes backups) {
}
