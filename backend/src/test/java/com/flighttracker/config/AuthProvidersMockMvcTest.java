package com.flighttracker.config;

import com.flighttracker.controller.AuthProvidersController;
import com.flighttracker.controller.ProfileController;
import com.flighttracker.profile.ProfileProperties;
import org.junit.jupiter.api.Nested;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.SpringBootConfiguration;
import org.springframework.boot.autoconfigure.EnableAutoConfiguration;
import org.springframework.boot.context.properties.EnableConfigurationProperties;
import org.springframework.boot.jdbc.autoconfigure.DataSourceAutoConfiguration;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.boot.webmvc.test.autoconfigure.AutoConfigureMockMvc;
import org.springframework.context.annotation.Import;
import org.springframework.http.HttpHeaders;
import org.springframework.test.web.servlet.MockMvc;
import org.springframework.test.web.servlet.MvcResult;

import static org.assertj.core.api.Assertions.assertThat;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.get;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.content;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.header;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.status;

/**
 * {@code GET /api/auth/providers} (section9-hq #261 step 7): the always-on
 * signal the SPA reads before anything else. Flag off it is a plain 200
 * {@code {"enabled":false}}; flag on it lists only the registered providers.
 * Neither creates a session or sets a session cookie.
 */
class AuthProvidersMockMvcTest {

    @SpringBootConfiguration
    @EnableAutoConfiguration(exclude = DataSourceAutoConfiguration.class)
    @EnableConfigurationProperties({ProfileProperties.class, OAuthClientProperties.class})
    @Import({ProfileSecurityConfig.class, OAuthClientConfig.class, ProfileController.class,
            AuthProvidersController.class, ProfileStoreTestConfig.class})
    static class MinimalApp {
    }

    private static void assertNoSession(MvcResult result) {
        assertThat(result.getRequest().getSession(false)).as("no session").isNull();
        assertThat(result.getResponse().getHeaders(HttpHeaders.SET_COOKIE))
                .as("no session cookie")
                .noneMatch(c -> c.startsWith("FT_SESSION") || c.startsWith("JSESSIONID"));
    }

    @Nested
    @SpringBootTest(
            classes = MinimalApp.class,
            properties = {
                    "spring.main.banner-mode=off",
                    "flighttracker.profile.enabled=false",
                    // Credentials present must not matter with the flag off.
                    "flighttracker.oauth.google.client-id=test-client-id",
                    "flighttracker.oauth.google.client-secret=test-client-secret"
            })
    @AutoConfigureMockMvc
    class FlagOff {

        @Autowired
        private MockMvc mvc;

        @Test
        void answersEnabledFalseWithNoSessionOrCookie() throws Exception {
            MvcResult result = mvc.perform(get("/api/auth/providers"))
                    .andExpect(status().isOk())
                    .andExpect(content().json("{\"enabled\":false}", true))
                    .andExpect(header().string(HttpHeaders.CACHE_CONTROL, "max-age=300, public"))
                    .andReturn();
            assertNoSession(result);
            assertThat(result.getResponse().getHeaders(HttpHeaders.SET_COOKIE))
                    .as("the flag-off response sets no cookie at all")
                    .isEmpty();
        }
    }

    @Nested
    @SpringBootTest(
            classes = MinimalApp.class,
            properties = {
                    "spring.main.banner-mode=off",
                    "flighttracker.profile.enabled=true",
                    "server.servlet.session.cookie.secure=false",
                    "flighttracker.oauth.google.client-id=",
                    "flighttracker.oauth.google.client-secret=",
                    // GitHub fully configured, Google not: only GitHub is listed.
                    "flighttracker.oauth.github.client-id=github-id",
                    "flighttracker.oauth.github.client-secret=github-secret"
            })
    @AutoConfigureMockMvc
    class FlagOn {

        @Autowired
        private MockMvc mvc;

        @Test
        void listsOnlyTheRegisteredProvidersWithNoSession() throws Exception {
            MvcResult result = mvc.perform(get("/api/auth/providers"))
                    .andExpect(status().isOk())
                    .andExpect(content().json("{\"enabled\":true,\"providers\":[\"github\"]}", true))
                    .andReturn();
            assertNoSession(result);
        }
    }
}
