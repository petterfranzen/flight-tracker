package com.flighttracker.service.schedule;

import com.flighttracker.config.AgentRequestGuard;
import com.flighttracker.service.ClientIpResolver;
import com.flighttracker.service.ClientRateLimiter;
import org.springframework.stereotype.Component;

import java.time.Clock;

/**
 * At most {@link #MAX_PER_HOUR} {@code GET /api/schedule/details} requests per client per rolling
 * hour (#547). Every cache miss behind that endpoint spends paid AeroDataBox units from a small
 * daily budget, so one anonymous caller cycling flight numbers could otherwise starve real
 * watched-flight lookups for the rest of the day.
 */
@Component
public class DetailsRateLimiter extends ClientRateLimiter {

    public static final int MAX_PER_HOUR = 10;

    public DetailsRateLimiter(Clock clock, ClientIpResolver clientIpResolver, AgentRequestGuard requestGuard) {
        super(MAX_PER_HOUR, clock, clientIpResolver, requestGuard);
    }
}
