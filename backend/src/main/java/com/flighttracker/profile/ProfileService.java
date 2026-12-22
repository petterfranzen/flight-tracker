package com.flighttracker.profile;

import com.flighttracker.repository.FavoriteRepository;
import com.flighttracker.repository.ProfileRepository;
import com.flighttracker.repository.ProfileSessionRepository;
import com.flighttracker.repository.WatchedFlightRepository;
import org.springframework.stereotype.Service;
import org.springframework.transaction.support.TransactionTemplate;

import java.util.Map;

/**
 * Profile writes that need more than one table.
 *
 * Two things: the first-sign-in merge (step 5b-3) and the explicit,
 * transactional account delete the design (§2) insists on. The schema declares no foreign keys between these tables,
 * and SQLite only enforces the ones it does have with PRAGMA foreign_keys=ON,
 * which the pooled connections do not set — so ON DELETE CASCADE would never
 * fire. The children are therefore deleted by hand, before the profile, inside
 * one transaction, so a failed delete leaves the account whole.
 */
@Service
public class ProfileService {

    private final ProfileRepository profiles;
    private final FavoriteRepository favorites;
    private final WatchedFlightRepository watchedFlights;
    private final ProfileSessionRepository sessions;
    private final TransactionTemplate transactionTemplate;

    public ProfileService(ProfileRepository profiles,
                          FavoriteRepository favorites,
                          WatchedFlightRepository watchedFlights,
                          ProfileSessionRepository sessions,
                          TransactionTemplate transactionTemplate) {
        this.profiles = profiles;
        this.favorites = favorites;
        this.watchedFlights = watchedFlights;
        this.sessions = sessions;
        this.transactionTemplate = transactionTemplate;
    }

    /**
     * The first-sign-in merge (step 5b-3, D4): adds every posted row whose key the
     * profile does not hold yet, in one transaction. A row the server already has
     * wins and is left untouched. Every statement is an insert-if-absent, so the
     * transaction takes the write lock with its first statement. The cap check throws
     * {@link ProfileLimitException} ({@code TOO_MANY_ROWS}) once the union passes
     * a cap, which rolls the whole merge back, so a rejected merge writes nothing.
     *
     * @param favoriteRows  posted favourites, key to data, already validated
     * @param watchedRows   posted watched flights, key to label, already validated
     */
    public void merge(Map<FavoriteRepository.Key, String> favoriteRows,
                      Map<WatchedFlightRepository.Key, String> watchedRows) {
        transactionTemplate.executeWithoutResult(status -> {
            // Writes only, never a read first: a deferred SQLite transaction that
            // reads and then writes fails with SQLITE_BUSY_SNAPSHOT when another
            // connection (the pollers) commits in between.
            favoriteRows.forEach(favorites::insertIfAbsent);
            watchedRows.forEach(watchedFlights::insertIfAbsent);
        });
    }

    /**
     * Erases a profile and everything attached to it (erasure, design §2.1), its
     * sessions in every browser included, in one transaction. Returns true when a
     * profile row was actually deleted, false when there was nothing to delete —
     * the API answers 204 either way, so a caller cannot probe for existence.
     */
    public boolean deleteProfile(String profileId) {
        Boolean deleted = transactionTemplate.execute(status -> {
            favorites.deleteAllForProfile(profileId);
            watchedFlights.deleteAllForProfile(profileId);
            sessions.deleteAllForProfile(profileId);
            return profiles.deleteById(profileId) > 0;
        });
        return Boolean.TRUE.equals(deleted);
    }
}
