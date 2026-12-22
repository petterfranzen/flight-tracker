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
 * The browser's half of a signed-in session: the {@code FT_SESSION} cookie, with
 * the attributes of {@code server.servlet.session.cookie.*}. It is always
 * {@code HttpOnly}.
 */
public record SessionCookie(String name, String path, boolean secure, SameSite sameSite) {

    /** The token the request carries, or null. */
    public String read(HttpServletRequest request) {
        Cookie cookie = WebUtils.getCookie(request, name);
        return cookie == null ? null : cookie.getValue();
    }

    /** Sets the cookie with a lifetime, so it outlives a browser restart. */
    public void write(HttpServletResponse response, String token, Duration maxAge) {
        response.addHeader(HttpHeaders.SET_COOKIE, ResponseCookie.from(name, token)
                .path(path)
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
