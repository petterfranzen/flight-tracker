package com.flighttracker.config;

import jakarta.servlet.FilterChain;
import jakarta.servlet.ServletException;
import jakarta.servlet.http.HttpServletRequest;
import jakarta.servlet.http.HttpServletResponse;
import org.springframework.http.HttpHeaders;
import org.springframework.http.HttpStatus;
import org.springframework.web.filter.OncePerRequestFilter;

import java.io.IOException;
import java.util.concurrent.Semaphore;

/**
 * At most {@link #MAX_CONCURRENT} sign-in callbacks at a time. Each one holds a request
 * thread while it waits for the provider ({@link SignInProviderCalls}), so a slow provider
 * may use up a few of the server's threads and never those that serve the map. One more
 * gets the same answer as a login that failed, at once, and can simply be tried again.
 */
class SignInCallbackLimitFilter extends OncePerRequestFilter {

    /** Of Tomcat's 200 request threads. A normal callback takes well under a second. */
    static final int MAX_CONCURRENT = 16;

    private final Semaphore slots = new Semaphore(MAX_CONCURRENT);

    @Override
    protected void doFilterInternal(HttpServletRequest request, HttpServletResponse response, FilterChain chain)
            throws ServletException, IOException {
        if (!slots.tryAcquire()) {
            response.setStatus(HttpStatus.FOUND.value());
            response.setHeader(HttpHeaders.LOCATION, ProfileSecurityConfig.LOGIN_PAGE + "?error");
            return;
        }
        try {
            chain.doFilter(request, response);
        } finally {
            slots.release();
        }
    }
}
