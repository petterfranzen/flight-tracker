package com.flighttracker.profile;

import com.flighttracker.model.Profile;

import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.util.Arrays;
import java.util.Base64;

/**
 * A profile's tag for the browser: the same for every session of one account and
 * different for any other, so a page can tell that somebody else has signed in
 * since. It says nothing else. It is a one-way hash of the random 128-bit profile
 * id, which itself stays on the server, and it identifies nobody to the server: the
 * session does that, and a tag is only ever compared with the session's own.
 */
public final class AccountTag {

    /** The request header a write names the account it is meant for with. */
    public static final String HEADER = "X-Profile-Account";

    /** 96 bits: plenty to tell two accounts apart. */
    private static final int TAG_BYTES = 12;

    private AccountTag() {
    }

    public static String of(Profile profile) {
        try {
            byte[] hash = MessageDigest.getInstance("SHA-256")
                    .digest(("account-tag:" + profile.id()).getBytes(StandardCharsets.UTF_8));
            return Base64.getUrlEncoder().withoutPadding().encodeToString(Arrays.copyOf(hash, TAG_BYTES));
        } catch (NoSuchAlgorithmException e) {
            throw new IllegalStateException("SHA-256 is required of every JVM", e);
        }
    }
}
