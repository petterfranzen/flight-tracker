package com.flighttracker.controller;

import jakarta.servlet.http.HttpServletRequest;
import jakarta.servlet.http.HttpServletResponse;
import jakarta.servlet.http.HttpSession;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty;
import org.springframework.http.HttpHeaders;
import org.springframework.http.ResponseCookie;
import org.springframework.stereotype.Component;

/**
 * Ends the caller's sign-in: invalidates the server-side session and clears the
 * session cookie ({@code FT_SESSION}), so the very next request is anonymous.
 *
 * <p>Shared by the two ways a session ends: {@code POST /api/auth/logout}
 * ({@link AuthController}, step 3b-1) and the account delete
 * {@code DELETE /api/profile} ({@link ProfileDataController}, step 5c-2).
 *
 * <p>Flag-conditional, like both callers: with the flag off there are no
 * profile sessions to end.
 */
@Component
@ConditionalOnProperty(prefix = "flighttracker.profile", name = "enabled", havingValue = "true")
public class SessionSignOut {

    private final String sessionCookieName;
    private final String sessionCookiePath;
    private final boolean sessionCookieSecure;
    private final boolean sessionCookieHttpOnly;
    private final String sessionCookieSameSite;

    public SessionSignOut(
            @Value("${server.servlet.session.cookie.name:JSESSIONID}") String sessionCookieName,
            @Value("${server.servlet.session.cookie.path:/}") String sessionCookiePath,
            @Value("${server.servlet.session.cookie.secure:false}") boolean sessionCookieSecure,
            @Value("${server.servlet.session.cookie.http-only:true}") boolean sessionCookieHttpOnly,
            @Value("${server.servlet.session.cookie.same-site:}") String sessionCookieSameSite) {
        this.sessionCookieName = sessionCookieName;
        this.sessionCookiePath = sessionCookiePath;
        this.sessionCookieSecure = sessionCookieSecure;
        this.sessionCookieHttpOnly = sessionCookieHttpOnly;
        this.sessionCookieSameSite = sessionCookieSameSite;
    }

    /** Invalidates the session, if there is one, and adds the cookie-clearing header. */
    public void signOut(HttpServletRequest request, HttpServletResponse response) {
        HttpSession session = request.getSession(false);
        if (session != null) {
            session.invalidate();
        }
        response.addHeader(HttpHeaders.SET_COOKIE, clearedSessionCookie().toString());
    }

    /**
     * The session cookie as a browser-clearing one: same name and path as the
     * cookie the container set, empty value and {@code Max-Age=0}, so the browser
     * drops it. Attributes mirror the app's own session cookie config.
     */
    private ResponseCookie clearedSessionCookie() {
        ResponseCookie.ResponseCookieBuilder builder = ResponseCookie.from(sessionCookieName, "")
                .path(sessionCookiePath)
                .maxAge(0);
        if (sessionCookieHttpOnly) {
            builder.httpOnly(true);
        }
        if (sessionCookieSecure) {
            builder.secure(true);
        }
        if (sessionCookieSameSite != null && !sessionCookieSameSite.isBlank()) {
            builder.sameSite(sessionCookieSameSite);
        }
        return builder.build();
    }
}
