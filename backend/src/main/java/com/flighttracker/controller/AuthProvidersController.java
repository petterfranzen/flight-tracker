package com.flighttracker.controller;

import com.flighttracker.profile.ProfileProperties;
import org.springframework.beans.factory.ObjectProvider;
import org.springframework.http.CacheControl;
import org.springframework.http.ResponseEntity;
import org.springframework.security.oauth2.client.registration.ClientRegistrationRepository;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.RestController;

import java.time.Duration;
import java.util.List;
import java.util.Map;

/**
 * Whether sign-in is on, and with which providers (section9-hq #261 step 7).
 *
 * <p>Always mapped, unlike the rest of the profile surface: the SPA asks this
 * first and, with the flag off (production today), gets a plain {@code 200
 * {"enabled":false}} and renders no sign-in control and sends no further
 * profile request. A {@code 503} from {@code GET /api/profile} would do the
 * same job but logs a failed request in every visitor's console.
 *
 * <p>With the flag on, {@code providers} lists only the registrations that
 * exist (a provider with no secret on the server is not registered), in a
 * fixed order. Nothing here touches the session, and the answer is the same
 * for every caller, so it may be cached briefly.
 */
@RestController
public class AuthProvidersController {

    private static final List<String> KNOWN = List.of("google", "github");

    private final ProfileProperties properties;
    private final ObjectProvider<ClientRegistrationRepository> registrations;

    public AuthProvidersController(ProfileProperties properties,
                                   ObjectProvider<ClientRegistrationRepository> registrations) {
        this.properties = properties;
        this.registrations = registrations;
    }

    @GetMapping("/api/auth/providers")
    public ResponseEntity<Map<String, Object>> providers() {
        Map<String, Object> body;
        if (!properties.enabled()) {
            body = Map.of("enabled", false);
        } else {
            ClientRegistrationRepository repository = registrations.getIfAvailable();
            List<String> configured = repository == null
                    ? List.of()
                    : KNOWN.stream().filter(id -> repository.findByRegistrationId(id) != null).toList();
            body = Map.of("enabled", true, "providers", configured);
        }
        return ResponseEntity.ok()
                .cacheControl(CacheControl.maxAge(Duration.ofMinutes(5)).cachePublic())
                .body(body);
    }
}
