package com.flighttracker.config;

import jakarta.servlet.http.Cookie;
import jakarta.servlet.http.HttpServletRequest;
import jakarta.servlet.http.HttpServletResponse;
import org.springframework.boot.web.server.Cookie.SameSite;
import org.springframework.http.HttpHeaders;
import org.springframework.http.ResponseCookie;
import org.springframework.web.util.WebUtils;

import java.time.Duration;

/**
 * The browser's half of a signed-in session: {@code __Host-FT_SESSION} over https,
 * always {@code HttpOnly} and for the whole site.
 *
 * <p>A browser accepts a {@code __Host-} cookie only from this very host, over https
 * and with {@code Path=/}. So a sibling host on the parent domain cannot plant a second
 * one that shadows the real session or signs the browser in to someone else's. The
 * prefix needs {@code Secure}, so plain-http development keeps the bare name.
 */
public record SessionCookie(String name, boolean secure, SameSite sameSite) {

    private static final String HOST_ONLY_PREFIX = "__Host-";

    /** The cookie for a configured base name, prefixed whenever a browser would accept that. */
    static SessionCookie named(String baseName, boolean secure, SameSite sameSite) {
        return new SessionCookie(secure ? HOST_ONLY_PREFIX + baseName : baseName, secure, sameSite);
    }

    /** The token the request carries, or null. */
    public String read(HttpServletRequest request) {
        Cookie cookie = WebUtils.getCookie(request, name);
        return cookie == null ? null : cookie.getValue();
    }

    /** Sets the cookie with a lifetime, so it outlives a browser restart. */
    public void write(HttpServletResponse response, String token, Duration maxAge) {
        response.addHeader(HttpHeaders.SET_COOKIE, ResponseCookie.from(name, token)
                .path("/")
                .maxAge(maxAge)
                .httpOnly(true)
                .secure(secure)
                .sameSite(sameSite.attributeValue())
                .build().toString());
    }

    /** Tells the browser to drop the cookie. */
    public void clear(HttpServletResponse response) {
        write(response, "", Duration.ZERO);
    }
}
