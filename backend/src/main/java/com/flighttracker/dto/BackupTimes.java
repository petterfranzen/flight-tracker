package com.flighttracker.dto;

import com.fasterxml.jackson.annotation.JsonInclude;
import com.fasterxml.jackson.annotation.JsonProperty;

import java.time.Instant;

/** When each app on this server was last backed up; one without a known good backup is left out. */
@JsonInclude(JsonInclude.Include.NON_NULL)
public record BackupTimes(@JsonProperty(FLIGHT_TRACKER) Instant flightTracker,
                          @JsonProperty(DINNER_PLANNER) Instant dinnerPlanner) {

    /** The names in the status file, and in the answer. */
    public static final String FLIGHT_TRACKER = "flight-tracker";
    public static final String DINNER_PLANNER = "dinner-planner";
}
