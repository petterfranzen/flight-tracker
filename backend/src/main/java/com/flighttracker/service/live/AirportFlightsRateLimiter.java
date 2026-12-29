package com.flighttracker.service.live;

import com.flighttracker.config.AgentRequestGuard;
import com.flighttracker.service.ClientIpResolver;
import com.flighttracker.service.ClientRateLimiter;
import org.springframework.stereotype.Component;

import java.time.Clock;

/**
 * At most {@link #MAX_PER_HOUR} {@code GET /api/airports/flights} requests per client per rolling
 * hour. Nothing behind that endpoint calls out, but each cache miss reads every live aircraft. An
 * open airport sheet asks once a minute, so this leaves room for several people behind one address.
 */
@Component
public class AirportFlightsRateLimiter extends ClientRateLimiter {

    public static final int MAX_PER_HOUR = 300;

    public AirportFlightsRateLimiter(Clock clock, ClientIpResolver clientIpResolver, AgentRequestGuard requestGuard) {
        super(MAX_PER_HOUR, clock, clientIpResolver, requestGuard);
    }
}
