package com.flighttracker.controller;

import com.flighttracker.config.SignInHandoffStore;
import jakarta.servlet.http.HttpServletRequest;
import jakarta.servlet.http.HttpServletResponse;
import jakarta.servlet.http.HttpSession;
import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty;
import org.springframework.http.HttpHeaders;
import org.springframework.http.ResponseEntity;
import org.springframework.security.core.Authentication;
import org.springframework.security.core.context.SecurityContext;
import org.springframework.security.core.context.SecurityContextHolder;
import org.springframework.security.web.context.HttpSessionSecurityContextRepository;
import org.springframework.security.web.csrf.CsrfAuthenticationStrategy;
import org.springframework.security.web.csrf.CsrfToken;
import org.springframework.security.web.csrf.CsrfTokenRepository;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RestController;

import java.util.Map;

/**
 * The app's half of the one-time sign-in handoff (section9-hq #485; the flow is
 * described on {@link SignInHandoffStore}).
 *
 * <p>Neither endpoint creates a session for an anonymous caller (#404): start only
 * sets the handoff cookie ({@code __Host-FT_HANDOFF}), and claim creates a session only for a
 * completed handoff. Neither takes a CSRF token, because both are called before
 * sign-in: a cross-site start can at most replace the caller's own pending handoff
 * with one nobody can complete, and the {@code SameSite=Strict} cookie is never sent
 * on a cross-site claim, so it claims nothing. Start is rate-limited with the sign-in
 * paths ({@link com.flighttracker.service.LoginRateLimitFilter}).
 *
 * <p>Mapped only with {@code flighttracker.profile.enabled=true}.
 */
@RestController
@RequestMapping("/api/auth")
@ConditionalOnProperty(prefix = "flighttracker.profile", name = "enabled", havingValue = "true")
public class SignInHandoffController {

    private final SignInHandoffStore handoffs;
    private final CsrfAuthenticationStrategy csrfRotation;
    private final HttpSessionSecurityContextRepository sessions = new HttpSessionSecurityContextRepository();

    /** @param csrfTokens the chain's own CSRF cookie repository, so the claim rotates the token like a login */
    public SignInHandoffController(SignInHandoffStore handoffs, CsrfTokenRepository csrfTokens) {
        this.handoffs = handoffs;
        this.csrfRotation = new CsrfAuthenticationStrategy(csrfTokens);
    }

    /** A new handoff: its id in the body, its secret in this jar's handoff cookie. */
    @PostMapping("/start")
    public ResponseEntity<Map<String, String>> start() {
        SignInHandoffStore.Started started = handoffs.start();
        return ResponseEntity.ok()
                .header(HttpHeaders.SET_COOKIE, handoffs.cookie(started.cookieValue()).toString())
                .body(Map.of("handoff", started.id()));
    }

    /**
     * Signs this jar in with the login that completed its handoff, once, rotates the CSRF
     * token as a login does, and clears the handoff cookie. Anything else — no cookie, a wrong one, an unknown, expired or
     * not-yet-completed handoff — is the same bare {@code 204} with nothing set.
     */
    @PostMapping("/claim")
    public ResponseEntity<Void> claim(HttpServletRequest request, HttpServletResponse response) {
        Authentication login = handoffs.claim(request);
        if (login == null) {
            return ResponseEntity.noContent().build();
        }
        // A fresh session for the new login, never one that existed before it (fixation).
        HttpSession existing = request.getSession(false);
        if (existing != null) {
            existing.invalidate();
        }
        SecurityContext context = SecurityContextHolder.createEmptyContext();
        context.setAuthentication(login);
        sessions.saveContext(context, request, response);
        // The same CSRF rotation a login runs (CsrfAuthenticationStrategy: the old
        // XSRF-TOKEN is cleared and a new one deferred); render the new token now, as the
        // SPA handler does, so this response sets the fresh cookie.
        csrfRotation.onAuthentication(login, request, response);
        CsrfToken rotated = (CsrfToken) request.getAttribute(CsrfToken.class.getName());
        if (rotated != null) {
            rotated.getToken();
        }
        // Added to the response directly: a ResponseEntity Set-Cookie header would replace
        // the session cookie the container has just added.
        response.addHeader(HttpHeaders.SET_COOKIE, handoffs.cookie("").toString());
        return ResponseEntity.noContent().build();
    }
}
