package com.flighttracker.config;

import jakarta.servlet.http.HttpServletResponse;
import org.springframework.http.MediaType;

import java.io.IOException;
import java.nio.charset.StandardCharsets;

/**
 * What the browser shows when a sign-in started in the home-screen app finished here
 * ({@link SignInCodes}). It stands alone, without the app's scripts or styles.
 */
final class SignInCodePage {

    private static final String HTML = """
            <!doctype html>
            <html lang="en">
            <head>
            <meta charset="utf-8">
            <meta name="viewport" content="width=device-width, initial-scale=1">
            <meta name="robots" content="noindex">
            <title>Finish signing in</title>
            <style>
            :root { color-scheme: dark; font: 1.125rem/1.5 system-ui, sans-serif; }
            body { max-width: 26rem; margin: 0 auto; padding: 3rem 1.25rem; }
            h1 { font-size: 1.5rem; }
            .code { font: 700 2.25rem/1.2 ui-monospace, monospace; margin: 1.5rem 0; }
            </style>
            </head>
            <body>
            <h1>Finish signing in</h1>
            <p>Remember this code. Then close this page, or open Skygrid from your Home Screen, and
            type it there:</p>
            <p class="code">%s</p>
            <p>It works once, for the next few minutes.</p>
            <p><strong>Did someone send you a link that led here? Close this page and don't share
            the code.</strong> Whoever has it can get into your account.</p>
            </body>
            </html>
            """;

    private SignInCodePage() {
    }

    static void write(HttpServletResponse response, String code) throws IOException {
        int half = code.length() / 2;
        response.setStatus(HttpServletResponse.SC_OK);
        response.setContentType(MediaType.TEXT_HTML_VALUE);
        response.setCharacterEncoding(StandardCharsets.UTF_8.name());
        response.getWriter().write(HTML.formatted(code.substring(0, half) + " " + code.substring(half)));
    }
}
