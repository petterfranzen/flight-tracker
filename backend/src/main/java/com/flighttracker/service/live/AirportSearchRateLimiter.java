package com.flighttracker.service.live;

import com.flighttracker.config.AgentRequestGuard;
import com.flighttracker.service.ClientIpResolver;
import com.flighttracker.service.ClientRateLimiter;
import org.springframework.stereotype.Component;

import java.time.Clock;

/**
 * At most {@link #MAX_PER_HOUR} {@code GET /api/airports/search} lookups per client per rolling
 * hour. Nothing behind it calls out, but each reads the airport table and often every live aircraft.
 * The box asks at most once per pause in the typing, so a name takes a handful: over a hundred
 * searches an hour, for everyone behind one address together.
 */
@Component
public class AirportSearchRateLimiter extends ClientRateLimiter {

    public static final int MAX_PER_HOUR = 600;

    public AirportSearchRateLimiter(Clock clock, ClientIpResolver clientIpResolver, AgentRequestGuard requestGuard) {
        super(MAX_PER_HOUR, clock, clientIpResolver, requestGuard);
    }
}
