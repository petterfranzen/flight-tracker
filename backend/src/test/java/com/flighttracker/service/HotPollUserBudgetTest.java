package com.flighttracker.service;

import com.flighttracker.repository.AppStateRepository;
import org.junit.jupiter.api.Test;

import static org.assertj.core.api.Assertions.assertThat;
import static org.mockito.Mockito.mock;

class HotPollUserBudgetTest {

    private static final String PEPPER = "hotpoll-budget-test-pepper-0123456789abcdef";

    private final AppStateRepository appState = mock(AppStateRepository.class);

    @Test
    void refundReturnsTheGrantBackSoItCanBeReused() {
        HotPollUserBudget budget = new HotPollUserBudget(appState, 900, PEPPER);
        String key = "203.0.113.5";

        // Three grants of 300 s each — exactly the daily cap.
        assertThat(budget.tryGrant(key, false, 300)).isTrue();
        assertThat(budget.tryGrant(key, false, 300)).isTrue();
        assertThat(budget.tryGrant(key, false, 300)).isTrue();

        // The fourth must be refused.
        assertThat(budget.tryGrant(key, false, 300)).isFalse();

        // Refund one grant — now 600 s used, 300 s free.
        budget.refund(key, false, 300);
        assertThat(budget.tryGrant(key, false, 300)).isTrue();

        // Still at the cap.
        assertThat(budget.tryGrant(key, false, 300)).isFalse();
    }

    @Test
    void refundIsANoOpForLocalCallers() {
        HotPollUserBudget budget = new HotPollUserBudget(appState, 300, PEPPER);
        String key = "203.0.113.5";

        assertThat(budget.tryGrant(key, false, 300)).isTrue();
        assertThat(budget.tryGrant(key, false, 300)).isFalse();

        // Refunding a local caller must not change anything — isLocal=true
        // bypasses the budget entirely, so refund must also be a no-op.
        budget.refund(key, true, 300);
        assertThat(budget.tryGrant(key, false, 300)).isFalse();
    }

    @Test
    void refundOfANonexistentGrantDoesNothing() {
        HotPollUserBudget budget = new HotPollUserBudget(appState, 900, PEPPER);
        String key = "203.0.113.5";

        assertThat(budget.tryGrant(key, false, 300)).isTrue();
        // Refunding a grant for an unknown key must not throw or corrupt state.
        budget.refund("198.51.100.99", false, 300);
        assertThat(budget.tryGrant(key, false, 300)).isTrue();
        assertThat(budget.tryGrant(key, false, 300)).isTrue();
        assertThat(budget.tryGrant(key, false, 300)).isFalse();
    }
}
