package com.flighttracker.controller;

import com.flighttracker.config.SignInCodes;
import com.flighttracker.config.SignInStart;
import jakarta.servlet.http.HttpServletRequest;
import jakarta.servlet.http.HttpServletResponse;
import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty;
import org.springframework.http.HttpStatus;
import org.springframework.http.MediaType;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RestController;

import java.util.Map;

/**
 * The home-screen app's half of a sign-in that finished in Safari ({@link SignInCodes}).
 *
 * <p>{@code 204} signed in, {@code 400} wrong code (try again), {@code 410} nothing to claim
 * any more (sign in again), {@code 503} the session could not be stored. Guarded by the same
 * CSRF rule, body cap and sign-in rate limit as the rest of the feature.
 *
 * <p>Mapped only with {@code flighttracker.profile.enabled=true}.
 */
@RestController
@RequestMapping("/api/auth")
@ConditionalOnProperty(prefix = "flighttracker.profile", name = "enabled", havingValue = "true")
public class SignInClaimController {

    private final SignInCodes codes;
    private final SignInStart signIn;

    public SignInClaimController(SignInCodes codes, SignInStart signIn) {
        this.codes = codes;
        this.signIn = signIn;
    }

    record ClaimRequest(String code) {
    }

    @PostMapping(path = "/claim", consumes = MediaType.APPLICATION_JSON_VALUE)
    public ResponseEntity<Map<String, String>> claim(
            @RequestBody ClaimRequest body, HttpServletRequest request, HttpServletResponse response) {
        SignInCodes.Claim claim = codes.claim(request, body.code());
        return switch (claim.outcome()) {
            case WRONG_CODE -> error(HttpStatus.BAD_REQUEST);
            case NOTHING_WAITING -> error(HttpStatus.GONE);
            case SIGNED_IN -> {
                if (!signIn.start(request, response, claim.login())) {
                    yield error(HttpStatus.SERVICE_UNAVAILABLE);
                }
                signIn.finish(request, response);
                yield ResponseEntity.noContent().build();
            }
        };
    }

    private static ResponseEntity<Map<String, String>> error(HttpStatus status) {
        return ResponseEntity.status(status).body(Map.of("error", status.getReasonPhrase()));
    }
}
