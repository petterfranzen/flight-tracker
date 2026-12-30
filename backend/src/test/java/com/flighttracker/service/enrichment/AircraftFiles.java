package com.flighttracker.service.enrichment;

import java.io.ByteArrayInputStream;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.UncheckedIOException;
import java.nio.charset.StandardCharsets;
import java.util.stream.Collectors;
import java.util.stream.Stream;
import java.util.zip.ZipEntry;
import java.util.zip.ZipOutputStream;

/** Small aircraft files in the Mictronics format, for tests. */
public final class AircraftFiles {

    private AircraftFiles() {
    }

    /** One aircraft per {@code "4CA536|EI-SCI|A20N|Airbus A320neo"}; the long name may be left out. */
    static byte[] of(String... aircraft) {
        return zip(AircraftBook.ENTRY, Stream.of(aircraft).map(a -> {
            String[] f = a.split("\\|", -1);
            return "\"%s\":{\"d\":\"%s\",\"f\":\"00\",\"r\":\"%s\",\"t\":\"%s\"}".formatted(f[0], f.length > 3 ? f[3] : "", f[1], f[2]);
        }).collect(Collectors.joining(",", "{", "}")));
    }

    /** The entry after another one, as in the real file. */
    static byte[] zip(String name, String json) {
        ByteArrayOutputStream out = new ByteArrayOutputStream();
        try (ZipOutputStream zip = new ZipOutputStream(out)) {
            zip.putNextEntry(new ZipEntry("dbversion.json"));
            zip.write("{\"version\":1}".getBytes(StandardCharsets.UTF_8));
            zip.putNextEntry(new ZipEntry(name));
            zip.write(json.getBytes(StandardCharsets.UTF_8));
        } catch (IOException e) {
            throw new UncheckedIOException(e);
        }
        return out.toByteArray();
    }

    /** A directory that has read such a file. */
    public static AircraftDirectory directory(String... aircraft) {
        AircraftDirectory directory = new AircraftDirectory();
        try {
            directory.use(AircraftBook.read(new ByteArrayInputStream(of(aircraft))));
        } catch (IOException e) {
            throw new UncheckedIOException(e);
        }
        return directory;
    }
}
