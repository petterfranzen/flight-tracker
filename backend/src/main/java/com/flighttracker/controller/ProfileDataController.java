package com.flighttracker.controller;

import com.flighttracker.profile.AccountTag;
import com.flighttracker.profile.ProfileExport;
import com.flighttracker.profile.ProfileLimitException;
import com.flighttracker.profile.ProfileLimits;
import com.flighttracker.profile.ProfileReader;
import com.flighttracker.profile.ProfileResolver;
import com.flighttracker.profile.ProfileService;
import com.flighttracker.profile.ProfileSnapshot;
import com.flighttracker.profile.ProfileRateLimiter;
import com.flighttracker.repository.FavoriteRepository;
import com.flighttracker.repository.ProfileGoneException;
import com.flighttracker.repository.WatchedFlightRepository;
import jakarta.servlet.http.HttpServletRequest;
import jakarta.servlet.http.HttpServletResponse;
import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty;
import org.springframework.http.ContentDisposition;
import org.springframework.http.HttpHeaders;
import org.springframework.http.HttpStatus;
import org.springframework.http.ResponseEntity;
import org.springframework.security.core.Authentication;
import org.springframework.web.bind.annotation.DeleteMapping;
import org.springframework.web.bind.annotation.ExceptionHandler;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.ModelAttribute;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.PutMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestHeader;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RequestParam;
import org.springframework.web.bind.annotation.RestController;
import tools.jackson.databind.JsonNode;
import tools.jackson.databind.ObjectMapper;

import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

/**
 * The write half of the profile API (design section9-hq #84, step 5b-1 and
 * 5b-2, D4): {@code PUT}/{@code DELETE /api/profile/favorite} upserts and
 * removes one favourite, {@code PUT}/{@code DELETE /api/profile/watched}
 * does the same for one watched flight, and {@code POST /api/profile/merge}
 * (5b-3) union-merges a browser's local lists into the profile on first sign-in.
 * {@code GET /api/profile/export} (5c-1) hands the person their data as a file, and
 * {@code DELETE /api/profile} (5c-2) erases the account and ends the session.
 *
 * <p>The profile is resolved through {@link ProfileResolver} — the same
 * first-sight insert the read uses ({@code ProfileReader}) — so a write to a
 * profile the server has never seen creates it and then applies the write; a
 * request is validated in full before that, so a rejected write creates nothing. The
 * profile id, the subject and its hash are server-side only (design §3) and
 * never appear in a request or a response.
 *
 * <p>Mapped only with {@code flighttracker.profile.enabled=true}, exactly like
 * {@code AuthController} and {@code ProfileResolver}. With the flag off there is
 * no bean at all, so the paths do not exist: the flag-off chain is permitAll
 * with CSRF off, and an always-mapped write would be reachable anonymously in
 * production.
 *
 * <p>Errors are <b>controller-local</b>, not a global handler. A write that
 * breaks a cap in {@code ProfileLimits} throws {@link ProfileLimitException},
 * which the handler below maps to {@code 409} for a full profile
 * ({@link ProfileLimitException.Reason#TOO_MANY_ROWS}, 200 favourites or 50
 * watched flights) and
 * {@code 400} for everything else — a missing or blank {@code kind}/{@code
 * itemKey}, an unknown kind, {@code data} that is not a JSON object, or
 * {@code data} over 2048 bytes. CSRF and the signed-out case are the flag-on
 * chain's job, not this controller's: a write with no token is a {@code 403},
 * an anonymous one a {@code 401}.
 *
 * <p>A request may name the account it is meant for ({@link AccountTag#HEADER}).
 * One that arrives in another account's session is a {@code 412} and does nothing:
 * the page that sent it was still showing the previous person's lists.
 *
 * <p>Every write — the four {@code PUT}/{@code DELETE}s and the merge — and the
 * export count against {@link ProfileRateLimiter} (5c-3) once the profile is
 * resolved: past 120 in a minute it is a {@code 429} with the generic error body,
 * and nothing is written. The account delete does not (a user must always be able
 * to leave): it is limited per client, by {@code SignOutRateLimitFilter}.
 */
@RestController
@RequestMapping("/api/profile")
@ConditionalOnProperty(prefix = "flighttracker.profile", name = "enabled", havingValue = "true")
public class ProfileDataController {

    /** The name a browser saves the export under. */
    static final String EXPORT_FILENAME = "flight-tracker-profile.json";

    private final ProfileResolver resolver;
    private final FavoriteRepository favorites;
    private final WatchedFlightRepository watchedFlights;
    private final ProfileService profileService;
    private final ProfileReader reader;
    private final ObjectMapper json;
    private final SessionSignOut signOut;
    private final ProfileRateLimiter limiter;

    public ProfileDataController(ProfileResolver resolver,
                                 FavoriteRepository favorites,
                                 WatchedFlightRepository watchedFlights,
                                 ProfileService profileService,
                                 ProfileReader reader,
                                 ObjectMapper json,
                                 SessionSignOut signOut,
                                 ProfileRateLimiter limiter) {
        this.resolver = resolver;
        this.favorites = favorites;
        this.watchedFlights = watchedFlights;
        this.profileService = profileService;
        this.reader = reader;
        this.json = json;
        this.signOut = signOut;
        this.limiter = limiter;
    }

    /** Runs before every handler here: refuses a request meant for an account other than the session's. */
    @ModelAttribute
    void requireSameAccount(@RequestHeader(name = AccountTag.HEADER, required = false) String account,
                            Authentication authentication) {
        if (account == null) {
            return;
        }
        boolean same = resolver.find(authentication)
                .filter(profile -> account.equals(AccountTag.of(profile)))
                .isPresent();
        if (!same) {
            throw new OtherAccountException();
        }
    }

    /**
     * Upserts one favourite: {@code {kind, itemKey, data}} (D4). The repository
     * enforces the caps ({@code ProfileLimits.checkFavorite}), so a full profile
     * is a {@code 409} and a bad row — the kind, the key or the data — a
     * {@code 400}, both through the handler below.
     */
    @PutMapping("/favorite")
    public ResponseEntity<Void> putFavorite(@RequestBody FavoriteWriteRequest body, Authentication authentication) {
        // Validate the whole row before resolving: resolving creates a first-sight
        // profile, and a rejected write must not leave one behind.
        String data = checkedFavoriteData(body);
        favorites.upsert(new FavoriteRepository.Key(profileId(authentication), body.kind(), body.itemKey()), data);
        return ResponseEntity.ok().build();
    }

    /**
     * Removes one favourite: {@code kind} and {@code itemKey} as query
     * parameters. Answers {@code 204} whether the row existed or not, so a
     * caller cannot probe another profile; a missing or blank key is a
     * {@code 400} (the same input rule as the write).
     */
    @DeleteMapping("/favorite")
    public ResponseEntity<Void> deleteFavorite(@RequestParam(required = false) String kind,
                                               @RequestParam(required = false) String itemKey,
                                               Authentication authentication) {
        requireKey(kind, itemKey);
        favorites.delete(new FavoriteRepository.Key(profileId(authentication), kind, itemKey));
        return ResponseEntity.noContent().build();
    }

    /**
     * Upserts one watched flight: {@code {flightNumber, flightDate, airport,
     * label}} (5b-2, D4), the watched twin of {@link #putFavorite}. The row is
     * validated in full ({@code ProfileLimits.checkWatchedFlight}) before the
     * profile is resolved, so a bad body is a {@code 400} and leaves no
     * first-sight profile behind; a full profile is the repository's {@code 409},
     * both through the handler below.
     */
    @PutMapping("/watched")
    public ResponseEntity<Void> putWatched(@RequestBody WatchedWriteRequest body, Authentication authentication) {
        ProfileLimits.checkWatchedFlight(body.flightNumber(), body.flightDate(), body.airport(), body.label());
        watchedFlights.upsert(watchedKey(authentication, body.flightNumber(), body.flightDate(), body.airport()),
                body.label());
        return ResponseEntity.ok().build();
    }

    /**
     * Removes one watched flight: {@code flightNumber}, {@code flightDate} and
     * {@code airport} as query parameters. Answers {@code 204} whether the row
     * existed or not; a missing, blank or malformed key is a {@code 400}, checked
     * before the resolve so a rejected delete creates no profile.
     */
    @DeleteMapping("/watched")
    public ResponseEntity<Void> deleteWatched(@RequestParam(required = false) String flightNumber,
                                              @RequestParam(required = false) String flightDate,
                                              @RequestParam(required = false) String airport,
                                              Authentication authentication) {
        ProfileLimits.checkWatchedFlight(flightNumber, flightDate, airport, null);
        watchedFlights.delete(watchedKey(authentication, flightNumber, flightDate, airport));
        return ResponseEntity.noContent().build();
    }

    /**
     * The first-sign-in merge (5b-3, D4): {@code {favorites, watched}} in the
     * write bodies' shapes, union-merged with the profile in one transaction. On
     * an equal key the server's row wins. Answers {@code 200} with the merged
     * {@code {favorites, watched}} in the {@code GET /api/profile} shape.
     *
     * <p>A body with a missing list, more than 200 favourites or 50 watched
     * flights, or any invalid row is a {@code 400}, checked in full before the
     * profile is resolved. A union over a cap is a {@code 409} and, as the merge
     * is one transaction, writes nothing.
     */
    @PostMapping("/merge")
    public ResponseEntity<MergeResponse> merge(@RequestBody MergeRequest body, Authentication authentication) {
        List<FavoriteWriteRequest> postedFavorites =
                requireList("favorites", body.favorites(), ProfileLimits.MAX_FAVORITES_PER_PROFILE);
        List<WatchedWriteRequest> postedWatched =
                requireList("watched", body.watched(), ProfileLimits.MAX_WATCHED_FLIGHTS_PER_PROFILE);
        List<String> favoriteData = new ArrayList<>();
        for (FavoriteWriteRequest favorite : postedFavorites) {
            favoriteData.add(checkedFavoriteData(favorite));
        }
        for (WatchedWriteRequest watched : postedWatched) {
            ProfileLimits.checkWatchedFlight(watched.flightNumber(), watched.flightDate(), watched.airport(),
                    watched.label());
        }

        String profileId = profileId(authentication);
        // A key posted twice keeps its first row, as the server's own row beats both.
        Map<FavoriteRepository.Key, String> favoriteRows = new LinkedHashMap<>();
        for (int i = 0; i < postedFavorites.size(); i++) {
            FavoriteWriteRequest favorite = postedFavorites.get(i);
            favoriteRows.putIfAbsent(new FavoriteRepository.Key(profileId, favorite.kind(), favorite.itemKey()),
                    favoriteData.get(i));
        }
        Map<WatchedFlightRepository.Key, String> watchedRows = new LinkedHashMap<>();
        for (WatchedWriteRequest watched : postedWatched) {
            WatchedFlightRepository.Key key = new WatchedFlightRepository.Key(
                    profileId, watched.flightNumber(), watched.flightDate(), watched.airport());
            if (!watchedRows.containsKey(key)) {
                watchedRows.put(key, watched.label());
            }
        }
        profileService.merge(favoriteRows, watchedRows);

        ProfileSnapshot merged = reader.read(authentication);
        return ResponseEntity.ok(new MergeResponse(merged.favorites(), merged.watched()));
    }

    /**
     * The data export (5c-1, D4): {@code {provider, createdAt, favorites, watched}}
     * as a JSON attachment, so a browser saves it as a file. Never the profile id,
     * the subject or its hash. A profile the server has never seen is created
     * first, as the read does.
     */
    @GetMapping("/export")
    public ResponseEntity<ProfileExport> export(Authentication authentication) {
        profileId(authentication); // counts the request
        ContentDisposition attachment = ContentDisposition.attachment()
                .filename(EXPORT_FILENAME)
                .build();
        return ResponseEntity.ok()
                .header(HttpHeaders.CONTENT_DISPOSITION, attachment.toString())
                .body(reader.export(authentication));
    }

    /**
     * The account delete (5c-2, design §2.1): erases the profile and its
     * favourites, watched flights and sessions (every browser's) in one transaction
     * ({@link ProfileService#deleteProfile}), then signs out — {@code FT_SESSION}
     * is cleared. Answers {@code 204} whether a
     * profile existed or not; the lookup never creates one. Only profile rows are
     * touched: {@code flight_position} has no link to a profile.
     */
    @DeleteMapping
    public ResponseEntity<Void> deleteProfile(Authentication authentication,
                                              HttpServletRequest request,
                                              HttpServletResponse response) {
        resolver.find(authentication)
                .ifPresent(profile -> profileService.deleteProfile(profile.id()));
        signOut.signOut(request, response);
        return ResponseEntity.noContent().build();
    }

    /** A merge list: present, at most {@code max} items, and no null item; a 400 otherwise. */
    private static <T> List<T> requireList(String field, List<T> items, int max) {
        if (items == null) {
            throw new ProfileLimitException(ProfileLimitException.Reason.INVALID, field, field + " is required");
        }
        if (items.size() > max) {
            throw new ProfileLimitException(ProfileLimitException.Reason.INVALID, field,
                    "a merge may carry at most " + max + " " + field);
        }
        if (items.contains(null)) {
            throw new ProfileLimitException(ProfileLimitException.Reason.INVALID, field, field + " has a null item");
        }
        return items;
    }

    /** One favourite checked in full (key, kind, data); answers the data as the JSON text a row stores. */
    private String checkedFavoriteData(FavoriteWriteRequest body) {
        requireKey(body.kind(), body.itemKey());
        String data = data(body.data());
        ProfileLimits.checkFavorite(body.kind(), body.itemKey(), data);
        return data;
    }

    /** The watched-flight row key for the signed-in profile, resolved on first sight. */
    private WatchedFlightRepository.Key watchedKey(Authentication authentication, String flightNumber,
                                                   String flightDate, String airport) {
        return new WatchedFlightRepository.Key(profileId(authentication), flightNumber, flightDate, airport);
    }

    /**
     * The signed-in user's profile id, resolved on first sight and never exposed; the
     * request counts against the per-profile rate limit.
     */
    private String profileId(Authentication authentication) {
        String id = resolver.resolve(authentication).id();
        checkRate(id);
        return id;
    }

    private void checkRate(String profileId) {
        if (!limiter.tryRequest(profileId)) {
            throw new RateLimitedException();
        }
    }

    /** The request's data as the JSON text a row stores; {@code null} stays null for the limits check. */
    private String data(JsonNode data) {
        return data == null || data.isNull() ? null : json.writeValueAsString(data);
    }

    private static void requireKey(String kind, String itemKey) {
        if (kind == null || kind.isBlank()) {
            throw new ProfileLimitException(ProfileLimitException.Reason.INVALID, "kind", "kind is required");
        }
        if (itemKey == null || itemKey.isBlank()) {
            throw new ProfileLimitException(ProfileLimitException.Reason.INVALID, "itemKey", "itemKey is required");
        }
    }

    /**
     * The one error mapping this API owns: a full profile is a {@code 409}, every
     * other {@link ProfileLimitException} a {@code 400}. The body names the field
     * and the reason — input field names only, never a profile id or subject.
     */
    @ExceptionHandler(ProfileLimitException.class)
    public ResponseEntity<Map<String, String>> onProfileLimit(ProfileLimitException e) {
        HttpStatus status = e.reason() == ProfileLimitException.Reason.TOO_MANY_ROWS
                ? HttpStatus.CONFLICT
                : HttpStatus.BAD_REQUEST;
        return ResponseEntity.status(status).body(Map.of("field", e.field(), "error", e.getMessage()));
    }

    /**
     * A profile over its request rate (5c-3): {@code 429} with the same generic body
     * {@code GenericErrorController} gives any error, so it names no profile.
     */
    @ExceptionHandler(RateLimitedException.class)
    public ResponseEntity<Map<String, String>> onRateLimited() {
        HttpStatus status = HttpStatus.TOO_MANY_REQUESTS;
        return ResponseEntity.status(status).body(Map.of("error", status.getReasonPhrase()));
    }

    /** The session belongs to another account than the request names. */
    @ExceptionHandler(OtherAccountException.class)
    public ResponseEntity<Map<String, String>> onOtherAccount() {
        HttpStatus status = HttpStatus.PRECONDITION_FAILED;
        return ResponseEntity.status(status).body(Map.of("error", status.getReasonPhrase()));
    }

    /** The account was deleted while this write was on its way: the caller is signed out. */
    @ExceptionHandler(ProfileGoneException.class)
    public ResponseEntity<Map<String, String>> onProfileGone() {
        HttpStatus status = HttpStatus.UNAUTHORIZED;
        return ResponseEntity.status(status).body(Map.of("error", status.getReasonPhrase()));
    }

    /** Thrown when a request is over the per-profile rate limit; carries nothing about the profile. */
    static final class RateLimitedException extends RuntimeException {
        RateLimitedException() {
            super(null, null, false, false);
        }
    }

    /** Thrown when a request names another account than its session's; carries nothing about either. */
    static final class OtherAccountException extends RuntimeException {
        OtherAccountException() {
            super(null, null, false, false);
        }
    }

    /** The body of a favourite write (D4): {@code {kind, itemKey, data}}. */
    public record FavoriteWriteRequest(String kind, String itemKey, JsonNode data) {
    }

    /** The body of a watched-flight write (5b-2, D4): {@code {flightNumber, flightDate, airport, label}}. */
    public record WatchedWriteRequest(String flightNumber, String flightDate, String airport, String label) {
    }

    /** The body of the merge (5b-3, D4): the browser's two lists, each item in its write body's shape. */
    public record MergeRequest(List<FavoriteWriteRequest> favorites, List<WatchedWriteRequest> watched) {
    }

    /** The merge's answer (5b-3, D4): the merged lists, as {@code GET /api/profile} gives them. */
    public record MergeResponse(List<ProfileSnapshot.FavoriteItem> favorites, List<ProfileSnapshot.WatchedItem> watched) {
    }
}
