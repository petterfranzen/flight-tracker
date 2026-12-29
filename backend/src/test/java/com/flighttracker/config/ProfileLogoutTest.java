package com.flighttracker.config;

import org.springframework.test.web.servlet.request.RequestPostProcessor;
import org.springframework.context.annotation.Bean;
import com.flighttracker.service.SignOutRateLimitFilter;
import com.flighttracker.service.ClientIpResolver;
import com.flighttracker.profile.ProfileRateLimiter;
import com.flighttracker.controller.AuthController;
import com.flighttracker.controller.SessionSignOut;
import com.flighttracker.controller.ProfileController;
import com.flighttracker.profile.AccountTag;
import com.flighttracker.profile.ProfileProperties;
import com.flighttracker.profile.ProfileResolver;
import com.flighttracker.profile.ProfileSessions;
import jakarta.servlet.http.Cookie;
import org.junit.jupiter.api.Test;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.boot.SpringBootConfiguration;
import org.springframework.boot.autoconfigure.EnableAutoConfiguration;
import org.springframework.boot.context.properties.EnableConfigurationProperties;
import org.springframework.boot.jdbc.autoconfigure.DataSourceAutoConfiguration;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.boot.webmvc.test.autoconfigure.AutoConfigureMockMvc;
import org.springframework.context.annotation.Import;
import org.springframework.test.web.servlet.MockMvc;
import org.springframework.test.web.servlet.MvcResult;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.RestController;

import static org.assertj.core.api.Assertions.assertThat;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.delete;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.get;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.post;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.status;

/**
 * Design section9-hq #84, step 3b-1: {@code POST /api/auth/logout}. Local sign-out
 * only — the stored session is deleted and the {@code FT_SESSION} cookie cleared, so
 * the next request is anonymous. It sits under the same scoped CSRF rule as the
 * profile writes (a token is required), and it must not widen that rule: no other
 * anonymous POST changes behaviour (pinned in {@link ProfileSecurityChainTest}).
 *
 * <p>The token is obtained the way the SPA does it: a first request issues the
 * readable {@code XSRF-TOKEN} cookie (the {@code .spa()} handler), and the POST
 * echoes it back in the {@code X-XSRF-TOKEN} header.
 */
@SpringBootTest(
        classes = ProfileLogoutTest.MinimalApp.class,
        properties = {
                "spring.main.banner-mode=off",
                "flighttracker.profile.enabled=true",
                "server.servlet.session.cookie.secure=false"
        })
@AutoConfigureMockMvc
class ProfileLogoutTest {

    @SpringBootConfiguration
    @EnableAutoConfiguration(exclude = DataSourceAutoConfiguration.class)
    @EnableConfigurationProperties(ProfileProperties.class)
    @Import({ProfileSecurityConfig.class, ProfileController.class, AuthController.class, SessionSignOut.class,
            SignOutRateLimitFilter.class, ProfileStoreTestConfig.class})
    static class MinimalApp {

        @Bean
        ClientIpResolver clientIpResolver() {
            return new ClientIpResolver("");
        }

        @RestController
        static class StubEndpoints {
            @GetMapping("/api/flights/live")
            String live() {
                return "live";
            }
        }
    }

    @Autowired
    private MockMvc mvc;

    @Autowired
    private ProfileResolver profiles;

    @Autowired
    private ProfileSessions sessions;

    /** The cookie of a browser that has signed in. */
    private Cookie signedIn() {
        return new Cookie("FT_SESSION", sessions.start(profiles.resolve("google", "logout-test-subject")));
    }

    /** The CSRF cookie the SPA reads off any response and echoes as a header. */
    private static Cookie csrfToken(MockMvc mvc) throws Exception {
        Cookie token = mvc.perform(get("/api/flights/live")).andReturn()
                .getResponse().getCookie("XSRF-TOKEN");
        assertThat(token).as("a readable XSRF-TOKEN cookie").isNotNull();
        return token;
    }

    @Test
    void logoutWithAValidTokenIsNoContentAndClearsTheSessionCookie() throws Exception {
        Cookie token = csrfToken(mvc);
        Cookie session = signedIn();
        mvc.perform(get("/api/profile").cookie(session)).andExpect(status().isOk());

        MvcResult result = mvc.perform(post("/api/auth/logout")
                        .cookie(session, token)
                        .header("X-XSRF-TOKEN", token.getValue()))
                .andExpect(status().isNoContent())
                .andReturn();

        assertThat(result.getResponse().getHeaders("Set-Cookie"))
                .as("the FT_SESSION cookie must be cleared")
                .anySatisfy(cookie -> {
                    assertThat(cookie).startsWith("FT_SESSION=");
                    assertThat(cookie).contains("Max-Age=0");
                });
        // A copy of the cookie is as dead as the browser's own.
        mvc.perform(get("/api/profile").cookie(session)).andExpect(status().isUnauthorized());
    }

    @Test
    void onlySignOutsWithAValidTokenUseTheAllowance() throws Exception {
        for (int i = 0; i < 2 * ProfileRateLimiter.MAX_PER_MINUTE; i++) {
            mvc.perform(post("/api/auth/logout").with(otherClient())).andExpect(status().isForbidden());
            mvc.perform(delete("/api/profile").with(otherClient())).andExpect(status().isForbidden());
        }

        Cookie token = csrfToken(mvc);
        for (int i = 0; i < ProfileRateLimiter.MAX_PER_MINUTE; i++) {
            mvc.perform(post("/api/auth/logout").with(otherClient())
                    .cookie(token).header("X-XSRF-TOKEN", token.getValue())).andExpect(status().isNoContent());
        }
        mvc.perform(post("/api/auth/logout").with(otherClient())
                .cookie(token).header("X-XSRF-TOKEN", token.getValue())).andExpect(status().isTooManyRequests());
    }

    /** An address no other test here uses, so the allowance starts full. */
    private static RequestPostProcessor otherClient() {
        return request -> {
            request.setRemoteAddr("198.51.100.20");
            return request;
        };
    }

    @Test
    void logoutWithoutATokenIsForbidden() throws Exception {
        Cookie session = signedIn();

        mvc.perform(post("/api/auth/logout").cookie(session))
                .andExpect(status().isForbidden());

        // A rejected logout must not touch the session.
        mvc.perform(get("/api/profile").cookie(session)).andExpect(status().isOk());
    }

    @Test
    void aLogoutMeantForAnotherAccountIsA412AndLeavesTheSession() throws Exception {
        Cookie token = csrfToken(mvc);
        Cookie session = signedIn();
        String other = AccountTag.of(profiles.resolve("google", "logout-test-other"));

        MvcResult result = mvc.perform(post("/api/auth/logout")
                        .cookie(session, token)
                        .header("X-XSRF-TOKEN", token.getValue())
                        .header(AccountTag.HEADER, other))
                .andExpect(status().isPreconditionFailed())
                .andReturn();

        assertThat(result.getResponse().getHeaders("Set-Cookie")).noneMatch(cookie -> cookie.startsWith("FT_SESSION="));
        mvc.perform(get("/api/profile").cookie(session)).andExpect(status().isOk());
    }

    @Test
    void aLogoutNamingTheSessionsOwnAccountEndsIt() throws Exception {
        Cookie token = csrfToken(mvc);
        Cookie session = signedIn();
        String own = AccountTag.of(profiles.resolve("google", "logout-test-subject"));

        // The second time there is no session left, which is what was asked for.
        for (int i = 0; i < 2; i++) {
            mvc.perform(post("/api/auth/logout")
                            .cookie(session, token)
                            .header("X-XSRF-TOKEN", token.getValue())
                            .header(AccountTag.HEADER, own))
                    .andExpect(status().isNoContent());
        }
        mvc.perform(get("/api/profile").cookie(session)).andExpect(status().isUnauthorized());
    }
}
