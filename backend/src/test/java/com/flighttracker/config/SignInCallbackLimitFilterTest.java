package com.flighttracker.config;

import jakarta.servlet.FilterChain;
import org.junit.jupiter.api.Test;
import org.springframework.mock.web.MockFilterChain;
import org.springframework.mock.web.MockHttpServletRequest;
import org.springframework.mock.web.MockHttpServletResponse;

import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.concurrent.TimeUnit;

import static org.assertj.core.api.Assertions.assertThat;

/** Callbacks waiting for a provider hold a bounded number of request threads. */
class SignInCallbackLimitFilterTest {

    @Test
    void oneCallbackTooManyIsAFailedLoginAtOnceAndTheSlotsComeBack() throws Exception {
        SignInCallbackLimitFilter filter = new SignInCallbackLimitFilter();
        int max = SignInCallbackLimitFilter.MAX_CONCURRENT;
        CountDownLatch waiting = new CountDownLatch(max);
        CountDownLatch providerAnswers = new CountDownLatch(1);
        FilterChain slow = (request, response) -> {
            waiting.countDown();
            try {
                providerAnswers.await(30, TimeUnit.SECONDS);
            } catch (InterruptedException e) {
                Thread.currentThread().interrupt();
            }
        };

        try (ExecutorService threads = Executors.newCachedThreadPool()) {
            List<Future<?>> inProgress = new ArrayList<>();
            for (int i = 0; i < max; i++) {
                inProgress.add(threads.submit(() -> {
                    filter.doFilter(callback(), new MockHttpServletResponse(), slow);
                    return null;
                }));
            }
            assertThat(waiting.await(10, TimeUnit.SECONDS)).isTrue();

            MockHttpServletResponse refused = new MockHttpServletResponse();
            MockFilterChain notReached = new MockFilterChain();
            filter.doFilter(callback(), refused, notReached);
            assertThat(refused.getStatus()).isEqualTo(302);
            assertThat(refused.getHeader("Location")).isEqualTo("/?error");
            assertThat(notReached.getRequest()).isNull();

            providerAnswers.countDown();
            for (Future<?> done : inProgress) {
                done.get(10, TimeUnit.SECONDS);
            }
        }

        MockFilterChain reached = new MockFilterChain();
        filter.doFilter(callback(), new MockHttpServletResponse(), reached);
        assertThat(reached.getRequest()).as("a finished callback gives its slot back").isNotNull();
    }

    private static MockHttpServletRequest callback() {
        return new MockHttpServletRequest("GET", "/login/oauth2/code/google");
    }
}
