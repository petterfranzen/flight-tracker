package com.flighttracker.repository;

/** A write for a profile that was deleted after the request was signed in; nothing was written. */
public final class ProfileGoneException extends RuntimeException {

    ProfileGoneException() {
        super("the profile no longer exists");
    }
}
