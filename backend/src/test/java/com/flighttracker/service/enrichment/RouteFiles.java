package com.flighttracker.service.enrichment;

import java.io.ByteArrayInputStream;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.UncheckedIOException;
import java.nio.charset.StandardCharsets;
import java.util.zip.GZIPOutputStream;

/** Small gzipped routes files in the VRS standing-data format, for tests. */
final class RouteFiles {

    private RouteFiles() {
    }

    /** One line per {@code "CALLSIGN AIRPORT-AIRPORT"}, under the real header and byte-order mark. */
    static byte[] of(String... routes) {
        StringBuilder csv = new StringBuilder("\uFEFF" + RouteBook.HEADER + "\r\n");
        for (String route : routes) {
            String[] parts = route.split(" ");
            csv.append(parts[0]).append(",SAS,1,SAS,").append(parts[1]).append("\r\n");
        }
        return gzip(csv.toString());
    }

    static byte[] gzip(String text) {
        ByteArrayOutputStream out = new ByteArrayOutputStream();
        try (GZIPOutputStream gz = new GZIPOutputStream(out)) {
            gz.write(text.getBytes(StandardCharsets.UTF_8));
        } catch (IOException e) {
            throw new UncheckedIOException(e);
        }
        return out.toByteArray();
    }

    static RouteBook book(String... routes) {
        try {
            return RouteBook.read(new ByteArrayInputStream(of(routes)));
        } catch (IOException e) {
            throw new UncheckedIOException(e);
        }
    }
}
