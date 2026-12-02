package com.flighttracker.profile;

import java.time.Instant;
import java.util.List;

/**
 * The body of {@code GET /api/profile/export} (design section9-hq #84, step 5c-1,
 * D4): everything the server holds for a profile that the person may take away —
 * the provider, when the profile was created, and the two lists in the
 * {@code GET /api/profile} item shapes.
 *
 * <p>Never the profile id, the subject or its hash (design §3): those are
 * server-side keys, not the person's data. The field order is the contract.
 */
public record ProfileExport(String provider,
                            Instant createdAt,
                            List<ProfileSnapshot.FavoriteItem> favorites,
                            List<ProfileSnapshot.WatchedItem> watched) {
}
