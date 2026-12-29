package com.flighttracker.config;

import com.flighttracker.profile.ProfileResolver;
import com.flighttracker.profile.ProfileSessions;
import jakarta.servlet.http.HttpServletRequest;
import jakarta.servlet.http.HttpServletResponse;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.dao.DataAccessException;
import org.springframework.security.core.Authentication;
import org.springframework.transaction.TransactionException;

import java.time.Duration;

/**
 * Starts a stored session for a completed login. Its id is always new, and whatever
 * session the browser came with is ended, so a planted cookie is never adopted
 * (session fixation).
 */
public class SignInStart {

    private static final Logger log = LoggerFactory.getLogger(SignInStart.class);

    private final ProfileSessions sessions;
    private final ProfileResolver profiles;
    private final SessionCookie cookie;

    SignInStart(ProfileSessions sessions, ProfileResolver profiles, SessionCookie cookie) {
        this.sessions = sessions;
        this.profiles = profiles;
        this.cookie = cookie;
    }

    /** False if the session could not be stored; the browser then keeps the one it came with. */
    public boolean start(HttpServletRequest request, HttpServletResponse response, Authentication login) {
        String token;
        try {
            token = sessions.replace(cookie.read(request), profiles.resolve(login));
        } catch (DataAccessException | TransactionException e) {
            log.warn("sign-in: could not store the session", e);
            return false;
        }
        cookie.write(response, token, ProfileSessions.ABSOLUTE_LIMIT);
        return true;
    }

    /** Ends what only the sign-in needed: the binding cookie and the CSRF token from before it. */
    public void finish(HttpServletRequest request, HttpServletResponse response) {
        BoundedAuthorizationRequestRepository.setCookie(response, "", Duration.ZERO, cookie.secure());
        ProfileSecurityConfig.csrfCookie(cookie.secure()).saveToken(null, request, response);
    }
}
