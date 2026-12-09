package com.flighttracker.controller;

import com.flighttracker.config.AgentRequestGuard;
import com.flighttracker.dto.PollingStatus;
import com.flighttracker.repository.AppStateRepository;
import com.flighttracker.service.ClientIpResolver;
import com.flighttracker.service.HotPollUserBudget;
import com.flighttracker.service.PollWindowService;
import com.flighttracker.service.RestartRateLimiter;
import jakarta.servlet.http.HttpServletRequest;
import org.junit.jupiter.api.Test;

import org.springframework.http.ResponseEntity;

import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.Mockito.lenient;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.when;

/**
 * When a quota-refused restart still spends the hot-poll budget, a caller
 * locked out by the per-key restart quota can burn through their entire
 * daily budget receiving nothing but 429s — and after that budget is gone,
 * even a fresh PollWindowService instance (different quota window) cannot
 * reopen the window because the shared budget has been exhausted.
 */
class AuditRestartBudgetTest {

    private static final String SITE_ORIGIN = "https://flight.pastabake.cloud";
    private static final String PEPPER = "audit-restart-budget-test-pepper-0123456789";

    private HttpServletRequest visitorFrom(String publicIp) {
        HttpServletRequest req = mock(HttpServletRequest.class);
        when(req.getRemoteAddr()).thenReturn("127.0.0.1");
        lenient().when(req.getHeader("CF-Connecting-IP")).thenReturn(publicIp);
        lenient().when(req.getHeader("Origin")).thenReturn(null);
        return req;
    }

    @Test
    void quotaRefusedRestartMustNotSpendHotPollBudget() {
        AppStateRepository appState = mock(AppStateRepository.class);
        lenient().when(appState.get(org.mockito.ArgumentMatchers.any()))
                .thenReturn(java.util.Optional.empty());

        // Six grants of 300 s = 1800 s daily cap.
        HotPollUserBudget budget = new HotPollUserBudget(appState, 1800, PEPPER);

        AgentRequestGuard guard = new AgentRequestGuard(SITE_ORIGIN, false);
        ClientIpResolver ipResolver = new ClientIpResolver("127.0.0.1,::1");

        // Controller A: quota = 3 per 15 min.
        PollWindowService windowA = new PollWindowService(appState, 300, 3, 15, 3000);
        RestartRateLimiter rateLimiterA = new RestartRateLimiter(100, 100);
        AgentController controllerA = new AgentController(
                windowA, rateLimiterA, budget, ipResolver, guard);

        HttpServletRequest req = visitorFrom("198.51.100.5");

        // Three restarts — all succeed (quota 3, budget 1800).
        assertThat(controllerA.restart(req).getStatusCode().value()).isEqualTo(200);
        assertThat(controllerA.restart(req).getStatusCode().value()).isEqualTo(200);
        assertThat(controllerA.restart(req).getStatusCode().value()).isEqualTo(200);

        // The next three are refused by the quota (4th, 5th, 6th).
        // Each refusal currently spends 300 s of budget — that's the bug.
        ResponseEntity<PollingStatus> r4 = controllerA.restart(req);
        assertThat(r4.getStatusCode().value()).isEqualTo(429);
        assertThat(r4.getHeaders().getFirst("Retry-After")).isNotNull();

        ResponseEntity<PollingStatus> r5 = controllerA.restart(req);
        assertThat(r5.getStatusCode().value()).isEqualTo(429);

        ResponseEntity<PollingStatus> r6 = controllerA.restart(req);
        assertThat(r6.getStatusCode().value()).isEqualTo(429);

        // Controller B: fresh PollWindowService (new quota window),
        // same budget. This restart MUST succeed — on main it returns
        // 429 because the three refusals already spent the remaining 900 s.
        PollWindowService windowB = new PollWindowService(appState, 300, 3, 15, 3000);
        RestartRateLimiter rateLimiterB = new RestartRateLimiter(100, 100);
        AgentController controllerB = new AgentController(
                windowB, rateLimiterB, budget, ipResolver, guard);

        HttpServletRequest reqB = visitorFrom("198.51.100.5");
        ResponseEntity<PollingStatus> bResult = controllerB.restart(reqB);
        assertThat(bResult.getStatusCode().value())
                .as("a fresh quota window must still have budget left — " +
                    "the three refusals above must not have spent it")
                .isEqualTo(200);
    }
}
