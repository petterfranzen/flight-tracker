package com.flighttracker.config;

import com.flighttracker.controller.AuthController;
import com.flighttracker.controller.ProfileController;
import com.flighttracker.controller.SessionSignOut;
import com.flighttracker.profile.ProfileProperties;
import com.flighttracker.profile.ProfileResolver;
import com.flighttracker.profile.ProfileSessions;
import jakarta.servlet.http.Cookie;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.SpringBootConfiguration;
import org.springframework.boot.autoconfigure.EnableAutoConfiguration;
import org.springframework.boot.context.properties.EnableConfigurationProperties;
import org.springframework.boot.jdbc.autoconfigure.DataSourceAutoConfiguration;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.boot.webmvc.test.autoconfigure.AutoConfigureMockMvc;
import org.springframework.context.annotation.Import;
import org.springframework.mock.web.MockHttpServletResponse;
import org.springframework.test.context.bean.override.mockito.MockitoSpyBean;
import org.springframework.test.web.servlet.MockMvc;

import java.time.Duration;

import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.Mockito.clearInvocations;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.times;
import static org.mockito.Mockito.verify;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.get;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.post;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.status;

/** The session cookie as production sets it (Secure), and how often a request looks its session up. */
@SpringBootTest(
        classes = StoredSessionCookieTest.MinimalApp.class,
        properties = {
                "spring.main.banner-mode=off",
                "flighttracker.profile.enabled=true",
                "server.servlet.session.cookie.secure=true"
        })
@AutoConfigureMockMvc
class StoredSessionCookieTest {

    private static final String NAME = "__Host-FT_SESSION";

    @SpringBootConfiguration
    @EnableAutoConfiguration(exclude = DataSourceAutoConfiguration.class)
    @EnableConfigurationProperties(ProfileProperties.class)
    @Import({ProfileSecurityConfig.class, ProfileController.class, AuthController.class, SessionSignOut.class,
            ProfileStoreTestConfig.class})
    static class MinimalApp {
    }

    @Autowired
    private MockMvc mvc;

    @Autowired
    private ProfileResolver profiles;

    @Autowired
    private SessionCookie sessionCookie;

    @MockitoSpyBean
    private ProfileSessions sessions;

    private String token;

    @BeforeEach
    void signIn() {
        token = sessions.start(profiles.resolve("google", "cookie-test-subject"));
        clearInvocations(sessions);
    }

    @Test
    void theCookieMeetsTheRulesOfItsHostPrefix() {
        MockHttpServletResponse response = new MockHttpServletResponse();
        sessionCookie.write(response, token, Duration.ofDays(30));

        assertThat(response.getHeader("Set-Cookie"))
                .startsWith(NAME + "=" + token + ";")
                .contains("Path=/;", "Secure", "HttpOnly", "SameSite=Lax")
                .doesNotContain("Domain");
    }

    @Test
    void aPlantedCookieNeitherShadowsTheSessionNorOutlivesTheSignOut() throws Exception {
        // All another host on the parent domain can plant is the name without the prefix,
        // even with a session of its own in it.
        String attackers = sessions.start(profiles.resolve("google", "attacker"));
        Cookie planted = new Cookie("FT_SESSION", attackers);
        Cookie own = new Cookie(NAME, token);

        mvc.perform(get("/api/profile").cookie(planted)).andExpect(status().isUnauthorized());
        mvc.perform(get("/api/profile").cookie(planted, own)).andExpect(status().isOk());
        verify(sessions, never()).find(attackers);

        Cookie csrf = mvc.perform(get("/api/profile")).andReturn().getResponse().getCookie("XSRF-TOKEN");
        MockHttpServletResponse signedOut = mvc.perform(post("/api/auth/logout").cookie(planted, own, csrf)
                        .header("X-XSRF-TOKEN", csrf.getValue()))
                .andExpect(status().isNoContent()).andReturn().getResponse();

        assertThat(signedOut.getHeaders("Set-Cookie"))
                .anySatisfy(cookie -> assertThat(cookie).startsWith(NAME + "=;").contains("Max-Age=0", "Secure"));
        assertThat(sessions.find(token)).isEmpty();
    }

    @Test
    void aProfileRequestLooksItsSessionUpOnce() throws Exception {
        mvc.perform(get("/api/profile").cookie(new Cookie(NAME, token))).andExpect(status().isOk());

        verify(sessions, times(1)).find(any());
    }
}
