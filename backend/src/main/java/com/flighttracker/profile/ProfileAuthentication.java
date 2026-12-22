package com.flighttracker.profile;

import com.flighttracker.model.Profile;
import org.springframework.security.authentication.AbstractAuthenticationToken;
import org.springframework.security.core.authority.AuthorityUtils;

/**
 * The caller of a request that carries a stored session ({@link ProfileSessions}):
 * just the profile, since neither the provider's token nor its subject is kept.
 */
public final class ProfileAuthentication extends AbstractAuthenticationToken {

    private final transient Profile profile;

    public ProfileAuthentication(Profile profile) {
        super(AuthorityUtils.NO_AUTHORITIES);
        this.profile = profile;
        setAuthenticated(true);
    }

    public Profile profile() {
        return profile;
    }

    @Override
    public Object getPrincipal() {
        return profile.id();
    }

    @Override
    public Object getCredentials() {
        return null;
    }

    @Override
    public boolean equals(Object other) {
        return other instanceof ProfileAuthentication that && profile.equals(that.profile);
    }

    @Override
    public int hashCode() {
        return profile.hashCode();
    }
}
