package com.flighttracker.config;

import com.flighttracker.profile.ProfileAuthentication;
import com.flighttracker.profile.ProfileSessions;
import jakarta.servlet.http.HttpServletRequest;
import jakarta.servlet.http.HttpServletResponse;
import org.springframework.security.core.context.SecurityContext;
import org.springframework.security.core.context.SecurityContextHolder;
import org.springframework.security.web.context.HttpRequestResponseHolder;
import org.springframework.security.web.context.SecurityContextRepository;
import org.springframework.security.web.util.matcher.RequestMatcher;

/**
 * Signs a request in from its stored session ({@link ProfileSessions}) instead of
 * from a container {@code HttpSession}, which would not survive a restart.
 *
 * <p>Only the paths that need a sign-in are looked up. Spring MVC asks every request
 * for its user, so without that rule each map poll from a signed-in browser would
 * read the session table, and depend on it.
 */
final class StoredSessionContextRepository implements SecurityContextRepository {

    /** Holds the request's looked-up context: Spring Security asks more than once. */
    private static final String LOADED = StoredSessionContextRepository.class.getName() + ".LOADED";

    private final ProfileSessions sessions;
    private final SessionCookie cookie;
    private final RequestMatcher signedInPaths;

    StoredSessionContextRepository(ProfileSessions sessions, SessionCookie cookie, RequestMatcher signedInPaths) {
        this.sessions = sessions;
        this.cookie = cookie;
        this.signedInPaths = signedInPaths;
    }

    /** Called lazily, through the interface's deferred default; looks the session up once per request. */
    @Override
    @SuppressWarnings("deprecation") // the interface still requires it
    public SecurityContext loadContext(HttpRequestResponseHolder holder) {
        HttpServletRequest request = holder.getRequest();
        if (!signedInPaths.matches(request)) {
            return SecurityContextHolder.createEmptyContext();
        }
        if (request.getAttribute(LOADED) instanceof SecurityContext loaded) {
            return loaded;
        }
        SecurityContext context = SecurityContextHolder.createEmptyContext();
        sessions.find(cookie.read(request))
                .ifPresent(profile -> context.setAuthentication(new ProfileAuthentication(profile)));
        request.setAttribute(LOADED, context);
        return context;
    }

    /**
     * Nothing to do: a session is started in one place only, the login's success
     * handler ({@link ProfileSecurityConfig}), which can also report a failure.
     */
    @Override
    public void saveContext(SecurityContext context, HttpServletRequest request, HttpServletResponse response) {
        // see above
    }

    @Override
    public boolean containsContext(HttpServletRequest request) {
        return loadDeferredContext(request).get().getAuthentication() != null;
    }
}
