package com.flighttracker.config;

import org.junit.jupiter.api.AfterEach;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.ValueSource;
import org.springframework.mock.web.MockServletContext;
import org.springframework.test.web.servlet.MockMvc;
import org.springframework.test.web.servlet.setup.MockMvcBuilders;
import org.springframework.web.context.support.AnnotationConfigWebApplicationContext;
import org.springframework.web.servlet.config.annotation.EnableWebMvc;

import java.net.MalformedURLException;
import java.net.URL;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.attribute.FileTime;
import java.time.Instant;

import static org.assertj.core.api.Assertions.assertThat;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.get;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.content;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.header;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.status;

/**
 * A rollback puts an older jar in place, and every file in it carries the
 * jar's time. Browsers that hold the newer build must still be given the
 * older one, the service worker and the pages it keeps above all.
 */
class SpaRevalidationTest {

    /** After the time of every file served here, as a browser holding a newer build sends. */
    private static final String NEWER_BUILD = "Sun, 20 Dec 2026 10:00:00 GMT";
    private static final Instant JAR_TIME = Instant.parse("2026-12-10T10:00:00Z");

    @TempDir
    Path classes;

    private AnnotationConfigWebApplicationContext context;
    private MockMvc mvc;

    @EnableWebMvc
    static class Mvc {
    }

    @BeforeEach
    void serveABuild() throws Exception {
        Files.createDirectories(classes.resolve("static"));
        for (String file : new String[] {"sw.js", "index.html", "privacy.html", "sign-in-elsewhere.html", "manifest.json"}) {
            write(file, "older " + file);
        }
        context = new AnnotationConfigWebApplicationContext();
        context.setServletContext(new MockServletContext());
        context.setClassLoader(new BuildFirstClassLoader(classes));
        context.register(Mvc.class, SpaWebConfig.class);
        context.refresh();
        mvc = MockMvcBuilders.webAppContextSetup(context).build();
    }

    @AfterEach
    void close() {
        context.close();
    }

    @ParameterizedTest
    @ValueSource(strings = {"/sw.js", "/index.html", "/privacy", "/sign-in-elsewhere", "/manifest.json"})
    void aNewerTimeAloneNeverMeansNotModified(String path) throws Exception {
        mvc.perform(get(path).header("If-Modified-Since", NEWER_BUILD))
                .andExpect(status().isOk())
                .andExpect(header().doesNotExist("Last-Modified"))
                .andExpect(header().string("Cache-Control", "no-cache"));
    }

    @Test
    void theWorkerIsNotModifiedOnlyWhileItsContentIsTheSame() throws Exception {
        String etag = mvc.perform(get("/sw.js")).andReturn().getResponse().getHeader("ETag");
        assertThat(etag).isNotBlank();
        mvc.perform(get("/sw.js").header("If-None-Match", etag)).andExpect(status().isNotModified());

        // Same file time, other content: what a second jar of the same moment looks like.
        write("sw.js", "other worker");
        mvc.perform(get("/sw.js").header("If-None-Match", etag).header("If-Modified-Since", NEWER_BUILD))
                .andExpect(status().isOk())
                .andExpect(content().string("other worker"));
    }

    private void write(String file, String text) throws Exception {
        Path path = classes.resolve("static").resolve(file);
        Files.writeString(path, text);
        Files.setLastModifiedTime(path, FileTime.from(JAR_TIME));
    }

    /** Finds this test's static/ before a real build that may be on the classpath. */
    private static final class BuildFirstClassLoader extends ClassLoader {
        private final Path root;

        BuildFirstClassLoader(Path root) {
            super(SpaRevalidationTest.class.getClassLoader());
            this.root = root;
        }

        @Override
        public URL getResource(String name) {
            Path file = root.resolve(name);
            try {
                return name.startsWith("static/") && Files.exists(file) ? file.toUri().toURL() : super.getResource(name);
            } catch (MalformedURLException e) {
                throw new IllegalStateException(e);
            }
        }
    }
}
