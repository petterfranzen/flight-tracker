package com.flighttracker.controller;

import com.flighttracker.profile.ProfileProperties;
import com.flighttracker.profile.ProfileRateLimiter;
import com.flighttracker.profile.ProfileReader;
import com.flighttracker.profile.ProfileResolver;
import com.flighttracker.profile.ProfileSnapshot;
import org.springframework.beans.factory.ObjectProvider;
import org.springframework.http.HttpStatus;
import org.springframework.http.ResponseEntity;
import org.springframework.security.core.Authentication;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RestController;

import java.util.Map;

/**
 * The profile read (design §84, step 5a-2): who is signed in, and the
 * favourites and watched flights their profile holds.
 *
 * <p>The endpoint is always mapped, so the flag's off state is observable to
 * the SPA exactly as designed (§7): with
 * {@code flighttracker.profile.enabled=false} it answers {@code 503} and the
 * frontend shows no sign-in control, never a broken one. With the flag on, the
 * security chain has already rejected an anonymous caller with {@code 401}, so
 * reaching the body means there is a session.
 *
 * <p>The rows are read by {@link ProfileReader}, which only exists with the flag
 * on, as do the resolver and the rate limiter — hence the {@link ObjectProvider}s:
 * with the flag off there are no such beans and this answers the 503 above, without
 * ever asking for one.
 *
 * <p>A read counts against {@link ProfileRateLimiter} like a write; past it, {@code 429}.
 *
 * <p>Only the provider id, the {@link com.flighttracker.profile.AccountTag} and the
 * profile's own lists are returned: no email,
 * no name, no avatar (§1.3), and no profile id or subject (§3).
 */
@RestController
@RequestMapping("/api/profile")
public class ProfileController {

    private final ProfileProperties properties;
    private final ObjectProvider<ProfileReader> readers;
    private final ObjectProvider<ProfileResolver> resolvers;
    private final ObjectProvider<ProfileRateLimiter> limiters;

    public ProfileController(ProfileProperties properties, ObjectProvider<ProfileReader> readers,
                             ObjectProvider<ProfileResolver> resolvers, ObjectProvider<ProfileRateLimiter> limiters) {
        this.properties = properties;
        this.readers = readers;
        this.resolvers = resolvers;
        this.limiters = limiters;
    }

    @GetMapping
    public ResponseEntity<?> profile(Authentication authentication) {
        if (!properties.enabled()) {
            return ResponseEntity.status(HttpStatus.SERVICE_UNAVAILABLE).build();
        }
        if (authentication == null || !authentication.isAuthenticated()) {
            // Belt and braces: the chain already answers 401 for this path.
            return ResponseEntity.status(HttpStatus.UNAUTHORIZED).build();
        }
        if (!limiters.getObject().tryRequest(resolvers.getObject().resolve(authentication).id())) {
            HttpStatus status = HttpStatus.TOO_MANY_REQUESTS;
            return ResponseEntity.status(status).body(Map.of("error", status.getReasonPhrase()));
        }
        return ResponseEntity.ok(readers.getObject().read(authentication));
    }
}
