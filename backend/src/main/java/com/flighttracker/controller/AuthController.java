package com.flighttracker.controller;

import com.flighttracker.profile.AccountTag;
import jakarta.servlet.http.HttpServletRequest;
import jakarta.servlet.http.HttpServletResponse;
import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty;
import org.springframework.http.HttpStatus;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestHeader;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RestController;

import java.util.Map;

/**
 * Signing out (design: section9-hq #84, step 3b-1).
 *
 * <p><b>Local logout only.</b> The server-side session is invalidated and the
 * session cookie cleared, so the very next request is anonymous. Nothing is sent
 * to the provider — no token revocation, no provider-side sign-out — because the
 * app never asked the provider for anything beyond the account id (design §1.5).
 *
 * <p>This is a state-changing {@code POST} and is covered by the same scoped CSRF
 * rule as the profile writes ({@link com.flighttracker.config.ProfileSecurityConfig}):
 * a POST with no token is a {@code 403}, exactly like {@code POST /api/profile},
 * while no other path gains a CSRF requirement.
 *
 * <p>The session handling itself is {@link SessionSignOut}, shared with the account
 * delete ({@code DELETE /api/profile}, step 5c-2).
 *
 * <p>Like a profile write, it may name the account it is meant for
 * ({@link AccountTag#HEADER}). In another account's session that is a {@code 412}
 * and nobody is signed out. Without the header, or with no session, it is done as asked.
 *
 * <p>Spring Security's own {@code LogoutFilter} and its generated {@code GET
 * /logout} page stay disabled — this endpoint is the app's whole sign-out story.
 *
 * <p>Mapped only with {@code flighttracker.profile.enabled=true}: with the flag
 * off there are no profile sessions to sign out of.
 */
@RestController
@RequestMapping("/api/auth")
@ConditionalOnProperty(prefix = "flighttracker.profile", name = "enabled", havingValue = "true")
public class AuthController {

    private final SessionSignOut signOut;

    public AuthController(SessionSignOut signOut) {
        this.signOut = signOut;
    }

    @PostMapping("/logout")
    public ResponseEntity<Map<String, String>> logout(
            @RequestHeader(name = AccountTag.HEADER, required = false) String account,
            HttpServletRequest request,
            HttpServletResponse response) {
        boolean another = account != null && signOut.profile(request)
                .filter(profile -> !account.equals(AccountTag.of(profile)))
                .isPresent();
        if (another) {
            HttpStatus status = HttpStatus.PRECONDITION_FAILED;
            return ResponseEntity.status(status).body(Map.of("error", status.getReasonPhrase()));
        }
        signOut.signOut(request, response);
        return ResponseEntity.noContent().build();
    }
}
