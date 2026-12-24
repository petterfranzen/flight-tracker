package com.flighttracker.controller;

import com.flighttracker.config.SessionCookie;
import com.flighttracker.model.Profile;
import com.flighttracker.profile.ProfileSessions;
import jakarta.servlet.http.HttpServletRequest;
import jakarta.servlet.http.HttpServletResponse;
import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty;
import org.springframework.stereotype.Component;

import java.util.Optional;

/**
 * Ends the caller's sign-in: deletes the stored session, which is its only copy,
 * and clears the session cookie ({@link SessionCookie}), so the very next request is
 * anonymous.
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

    private final ProfileSessions sessions;
    private final SessionCookie cookie;

    public SessionSignOut(ProfileSessions sessions, SessionCookie cookie) {
        this.sessions = sessions;
        this.cookie = cookie;
    }

    /** The profile the caller is signed in to, if any. */
    public Optional<Profile> profile(HttpServletRequest request) {
        return sessions.find(cookie.read(request));
    }

    /** Ends the session, if there is one, and adds the cookie-clearing header. */
    public void signOut(HttpServletRequest request, HttpServletResponse response) {
        sessions.end(cookie.read(request));
        cookie.clear(response);
    }
}
