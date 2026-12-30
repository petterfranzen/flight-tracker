-- Flight Tracker schema (SQLite — cloud migration A2, PLAN.md §6)
-- Migrations are additive and backward-compatible for one release: add
-- nullable columns or new tables; never drop, rename or retype within the
-- rollback window. There are no down-migrations — a rollback lands the
-- previous jar on this already-migrated file — so a statement that removes
-- or changes a column the older jar still writes leaves that jar failing
-- its INSERTs while /api/health (SELECT 1) keeps reporting healthy. The
-- rule is enforced by SchemaMigrationGuardTest; a deliberate exception
-- must be explicit and explained, with an
-- `-- additive-migrations: allow <reason>` comment on the line immediately
-- above (or inline with) the statement.

-- Design goal: every position report is kept (never overwritten), so usage
-- (flight hours, distance flown, utilisation %) can be derived later from
-- the historic series rather than from a "current state" row.
--
-- Every timestamp column below is an INTEGER storing epoch milliseconds
-- UTC — SQLite has no native timestamp type, and this is the one
-- Instant<->long convention the whole app uses (see repository/
-- Timestamps.java). now() has no SQLite equivalent worth relying on for
-- this either: every write binds its own timestamp from a Clock bean
-- instead (PLAN.md §6 item 4), so tests can use a fixed Clock and get
-- deterministic cutoffs.
--
-- Single process now (cloud migration A1), so the advisory-lock dance the
-- Postgres version of this file needed for three containers racing
-- CREATE TABLE on the same cold boot no longer applies — there's only ever
-- one writer starting this script.
--
-- auto_vacuum must be set before this database's first table is created,
-- and — this bit is *not* obvious — before any connection that flips
-- journal_mode to WAL touches the file either, since that switch is
-- itself a transaction that finalizes the page auto_vacuum's value lives
-- on. A pooled DataSource whose connections carry journal_mode=WAL (this
-- app's does) can easily win that race against a plain PRAGMA statement
-- placed here, silently leaving auto_vacuum at SQLite's default (NONE) —
-- confirmed the hard way. So this is no longer set here: see
-- config/SqliteDataSourceConfig.setAutoVacuumOnFreshDatabase, which sets
-- it via a bare, un-pragma'd connection *before* the pooled DataSource
-- (and this script) ever open the file. INCREMENTAL over the default
-- (NONE) or FULL: PositionRetentionService calls PRAGMA
-- incremental_vacuum(2000) after every retention run (see below) to
-- reclaim freed pages in small, predictable steps instead of either
-- leaking free space forever (NONE) or paying a full, blocking VACUUM's
-- cost (FULL would auto-compact on every transaction commit, not just
-- when asked).

CREATE TABLE IF NOT EXISTS aircraft (
    icao24                     TEXT PRIMARY KEY,   -- ICAO 24-bit transponder address, hex
    registration               TEXT,
    model                      TEXT,
    operator                   TEXT,
    -- Dossier enrichment (registration/model/operator via adsbdb.com,
    -- origin/destination via authenticated OpenSky /flights/aircraft),
    -- fetched lazily once per aircraft the first time we see it — see
    -- AircraftEnrichmentService.
    origin_airport             TEXT,
    origin_airport_name        TEXT,   -- from adsbdb's callsign route lookup when available, backfilled from `airport` otherwise — see AirportLookupService
    destination_airport        TEXT,
    destination_airport_name   TEXT,
    -- Coordinates — adsbdb's callsign route lookup returns these alongside
    -- the name/code. destination_airport_lat/lon is what makes ETA
    -- computable (great-circle distance to current position / current
    -- groundspeed) — see AircraftController.
    origin_airport_lat         REAL,
    origin_airport_lon         REAL,
    destination_airport_lat    REAL,
    destination_airport_lon    REAL,
    metadata_fetched_at        INTEGER,
    -- OpenSky-confirmed landing for the current leg, checked lazily the
    -- moment a dossier request lands on an aircraft AircraftController's
    -- own silence+descending heuristic already presumes landed (see
    -- LiveVisibilityWindows.PRESUMED_LANDED_SILENCE) — see
    -- OpenSkyFlightsClient.confirmLanded and AircraftEnrichmentService.
    -- checkLandingIfNeeded. landing_check_observed_at is the last position
    -- report's observed_at this aircraft was checked against; comparing it
    -- to the *current* latest report's observed_at is what both throttles
    -- re-checking (no new report yet means nothing could have changed) and
    -- invalidates a stale confirmation once a new leg's reports start
    -- coming in, without needing an explicit reset anywhere.
    -- landing_confirmed_at is OpenSky's own reported arrival time (null if
    -- never confirmed, including "not checked yet" and "checked, but
    -- OpenSky doesn't show it landed").
    landing_check_observed_at  INTEGER,
    landing_confirmed_at       INTEGER,
    first_seen_at              INTEGER NOT NULL,
    -- No longer maintained after the row is created — the per-sweep bump
    -- was ~2.76M updates/day against a column nothing reads, so it was
    -- removed from both write paths. Effectively "first report seen" now.
    -- Kept rather than dropped only because it's NOT NULL and costs
    -- nothing to leave in place.
    last_seen_at               INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS flight_position (
    id               INTEGER PRIMARY KEY,   -- SQLite rowid alias; auto-assigned on NULL insert, same role BIGSERIAL had
    icao24           TEXT NOT NULL REFERENCES aircraft(icao24),
    callsign         TEXT,
    observed_at      INTEGER NOT NULL,      -- when the position was true, not when we inserted it
    latitude         REAL NOT NULL,
    longitude        REAL NOT NULL,
    altitude_m       REAL,
    velocity_ms      REAL,
    heading_deg      REAL,
    vertical_rate_ms REAL,
    on_ground        INTEGER NOT NULL DEFAULT 0,   -- SQLite has no BOOLEAN; 0/1
    agent_source     TEXT NOT NULL,         -- which agent/data source reported this
    inserted_at      INTEGER NOT NULL
);

-- Partial index: this table's overwhelming majority of reads (findLive /
-- LiveStateStore.warmUp, the dossier's leg lookups) only ever care about
-- recent, in-the-air positions, so on_ground = 0 rows are the only ones
-- worth a dedicated observed_at-ordered index.
CREATE INDEX IF NOT EXISTS idx_position_recent ON flight_position (observed_at DESC) WHERE on_ground = 0;

-- Serves PositionRetentionService's rolling retention-window delete
-- predicate. Without it that DELETE (and LiveStateStore.warmUp's own
-- windowed read) would be a full table scan every run.
CREATE INDEX IF NOT EXISTS idx_position_observed_at ON flight_position (observed_at);

-- Serves findCurrentLegTakeoffTime/findAltitudeAtOrBefore-style lookups:
-- both filter by (icao24, on_ground) and scan observed_at.
CREATE INDEX IF NOT EXISTS idx_position_icao_ground_time ON flight_position (icao24, on_ground, observed_at);

-- Prevents a duplicate report if two agents (or two poll cycles) see the
-- same broadcast in the same polling window — ON CONFLICT DO NOTHING keys
-- off exactly this index.
CREATE UNIQUE INDEX IF NOT EXISTS uq_position_icao_time_source
    ON flight_position (icao24, observed_at, agent_source);

-- Static ICAO-code -> name/location reference data (OurAirports, public
-- domain), seeded once from a bundled CSV — see AirportSeedService. Fills
-- the gap adsbdb leaves: adsbdb only ever returns an airport's name as
-- part of a resolved flight-route lookup, with no standalone "look up this
-- code" endpoint, so a route resolved via OpenSky's fallback path (bare
-- codes only, see OpenSkyFlightsClient) previously had no way to get a
-- name at all. See AirportLookupService for how this backfills that gap.
CREATE TABLE IF NOT EXISTS airport (
    icao_code    TEXT PRIMARY KEY,
    iata_code    TEXT,
    name         TEXT NOT NULL,
    municipality TEXT,
    country      TEXT,
    latitude     REAL,
    longitude    REAL
);

-- Small write-through key/value store (see repository/AppStateRepository)
-- for the handful of counters that must survive a process restart even
-- though most former cross-container state lives in plain in-memory
-- fields since cloud migration A1 (PLAN.md §6 item 6). Holds the global
-- hot-poll-daily-call-budget counter (keys 'hotpoll.window_start' /
-- 'hotpoll.call_count') and, one row per client IP, the per-IP
-- hot-poll-seconds-per-ip-per-day budget (keys 'hotpoll.ip.<ip>') — see
-- PollWindowService and HotPollUserBudget respectively. Also the day's
-- OpenSky route lookups ('opensky.route_lookups'), see OpenSkyFlightsClient.
CREATE TABLE IF NOT EXISTS app_state (
    key        TEXT PRIMARY KEY,
    value      TEXT NOT NULL,
    updated_at INTEGER NOT NULL
);

-- aircraft_latest_position, poll_window, viewport_state (all previously
-- unused-but-kept for this exact commit, see cloud migration A1's schema
-- comments) are gone: LiveStateStore, PollWindowService and ViewportService
-- have held this state in memory since A1, and SQLite — unlike Postgres
-- pre-migration — was never asked to serve it, so there's no "drop later"
-- deferral needed here the way A1 had to defer to this migration.

-- Origin/destination keyed by *callsign*, not by aircraft (see
-- CallsignRouteService). Airlines fly a different flight number on every
-- leg, so the callsign is what actually identifies "this flight"; the
-- aircraft table's route columns used to hold whatever route an airframe
-- was first enriched with, forever, which showed long-finished legs as the
-- current destination. No longer read or written: routes now come from a
-- file (RouteFileUpdater). The table stays for a rollback to the previous
-- jar, and SavedAdsbdbRouteCleanup can empty it. Its rows came from adsbdb's
-- schedule-based callsign database. found = 0 records a confirmed miss (charter/GA/
-- military callsigns adsbdb doesn't know) so it isn't re-asked every pass;
-- fetched_at drives re-checking both kinds after a TTL.
-- A new table rather than new aircraft columns: schema.sql only ever runs
-- CREATE ... IF NOT EXISTS, so a new table reaches an existing database
-- with no migration step.
CREATE TABLE IF NOT EXISTS callsign_route (
    callsign                 TEXT PRIMARY KEY,   -- trimmed, upper-case
    found                    INTEGER NOT NULL,
    origin_airport           TEXT,
    origin_airport_name      TEXT,
    origin_airport_lat       REAL,
    origin_airport_lon       REAL,
    destination_airport      TEXT,
    destination_airport_name TEXT,
    destination_airport_lat  REAL,
    destination_airport_lon  REAL,
    fetched_at               INTEGER NOT NULL    -- epoch millis
);

-- One row per landing direction of a runway (a physical 01L/19R is two
-- rows), trimmed from OurAirports runways.csv (public domain) to the
-- airports in `airport` — see RunwaySeedService and scripts/build-runways-tsv.py.
-- threshold_* is the (displaced) landing threshold and heading_deg the
-- true heading. Reference data for the coverage-gap estimator, which reads
-- it through the in-memory RunwayIndex rather than querying this table.
CREATE TABLE IF NOT EXISTS runway (
    airport_icao  TEXT NOT NULL,
    ident         TEXT NOT NULL,
    threshold_lat REAL NOT NULL,
    threshold_lon REAL NOT NULL,
    heading_deg   REAL NOT NULL,
    elevation_m   REAL,
    length_m      REAL NOT NULL,
    PRIMARY KEY (airport_icao, ident)
);

-- Training data for a learned landing model (docs/agents/PROGRESS.md, Phase 2).
-- One compact row per track end: the moment an aircraft that matters for
-- landing inference went silent inside coverage (a coverage gap). Written
-- once by TrainingDataService (INSERT ... ON CONFLICT DO NOTHING, so ticks and
-- restarts are idempotent) with the last-report kinematics, trend features
-- from the last ~10 minutes, the approach geometry and the physics estimate
-- at that moment. The inferred_* columns are set once, when the gap first
-- reaches LANDED_INFERRED. Only numbers and short text, never a track.
-- No foreign keys: aircraft and flight_position are pruned after 7 days and
-- 72 hours and these rows must outlive them (flighttracker.training.retention-days).
-- geo_* are the ApproachGeometry fields. All times are epoch millis.
CREATE TABLE IF NOT EXISTS track_end_feature (
    icao24                       TEXT NOT NULL,
    last_observed_at             INTEGER NOT NULL,
    captured_at                  INTEGER NOT NULL,
    features_version             INTEGER NOT NULL,
    callsign                     TEXT,
    origin_icao                  TEXT,
    destination_icao             TEXT,
    last_lat                     REAL NOT NULL,
    last_lon                     REAL NOT NULL,
    last_altitude_m              REAL,
    last_vertical_rate_ms        REAL,
    last_ground_speed_ms         REAL,
    last_track_deg               REAL,
    point_count                  INTEGER NOT NULL,
    window_seconds               REAL,
    altitude_change_m            REAL,
    mean_vertical_rate_ms        REAL,
    geo_height_above_threshold_m REAL,
    geo_vertical_rate_ms         REAL,
    geo_ground_speed_ms          REAL,
    geo_distance_to_threshold_m  REAL,
    geo_cross_track_m            REAL,
    geo_heading_diff_deg         REAL,
    geo_glide_path_deviation_m   REAL,
    geo_go_around_signature      INTEGER,
    geo_airport_icao             TEXT,
    geo_runway_ident             TEXT,
    state                        TEXT NOT NULL,
    landing_probability          REAL NOT NULL,
    touchdown_at                 INTEGER,
    landing_airport_icao         TEXT,
    landing_runway               TEXT,
    estimator_model              TEXT,
    inferred_state               TEXT,
    inferred_probability         REAL,
    inferred_at                  INTEGER,
    PRIMARY KEY (icao24, last_observed_at)
);
-- Serves the retention prune (the key leads with icao24, so it cannot).
CREATE INDEX IF NOT EXISTS idx_track_end_feature_captured_at ON track_end_feature (captured_at);

-- What happened to a track end: the label for the row above with the same key.
-- outcome is LANDED or AIRBORNE, and label_source is adsb_ground, adsb_airborne
-- or a confirmation provider id. The first label wins, except that a
-- provider's LANDED replaces an adsb_airborne label when the landing falls
-- inside the gap (see TrainingDataRepository.confirmLanded). For a provider
-- label resumed_at is the reported landing time and resumed_lat/lon are null.
-- No label means unknown (for example the aircraft was evicted first).
CREATE TABLE IF NOT EXISTS track_end_label (
    icao24              TEXT NOT NULL,
    last_observed_at    INTEGER NOT NULL,
    outcome             TEXT NOT NULL,
    label_source        TEXT NOT NULL,
    resumed_at          INTEGER,
    resumed_lat         REAL,
    resumed_lon         REAL,
    gap_seconds         INTEGER,
    landed_airport_icao TEXT,
    labelled_at         INTEGER NOT NULL,
    PRIMARY KEY (icao24, last_observed_at)
);
CREATE INDEX IF NOT EXISTS idx_track_end_label_labelled_at ON track_end_label (labelled_at);

-- Optional social login, server-side profiles (design: section9-hq #84, step 1).
-- Login is optional: anonymous use keeps the browser store, and none of these
-- tables are touched unless someone signs in. The app moves from accountless to
-- having accounts, so the columns here are deliberately the minimum: a provider
-- and a *hashed* subject id, never an email, name or avatar — scope=openid alone
-- means the provider never even sends the rest (see the design, §1.3).
--
-- One row per person who chose to sign in. `id` is opaque and random (128 bits
-- from SecureRandom, base64url), never derived from the subject; it is the key a
-- future push subscription or watch-notification row would hang off, so it is
-- shaped to accept one without changing this table.
CREATE TABLE IF NOT EXISTS profile (
    id           TEXT PRIMARY KEY,   -- 128 bits from SecureRandom, base64url; server-side only
    provider     TEXT NOT NULL,      -- 'google' | 'github'
    subject_hash TEXT NOT NULL,      -- hex HMAC-SHA256 of provider || ':' || sub, keyed with the subject pepper; the raw sub is never stored
    created_at   INTEGER NOT NULL,
    last_seen_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_profile_identity ON profile (provider, subject_hash);

-- Favourites, keyed the way the frontend already keys them. `data` keeps the
-- server dumb: it stores the FavoriteRoute / FavoriteAircraft JSON the frontend
-- already speaks (frontend/src/favorites.ts) verbatim, so a new favourite field
-- later needs no schema change.
CREATE TABLE IF NOT EXISTS favorite (
    profile_id TEXT NOT NULL,
    kind       TEXT NOT NULL,        -- 'route' | 'aircraft'
    item_key   TEXT NOT NULL,        -- routeKey(origin,destination) or icao24 — the same keys favorites.ts uses
    data       TEXT NOT NULL,        -- the FavoriteRoute / FavoriteAircraft JSON the frontend already speaks
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (profile_id, kind, item_key)
);

-- Watched flights, mirroring watchKey(w). Kept until the user deletes them,
-- except that a row whose flight_date is more than 7 days old is useless (the
-- flight is long gone) — PositionRetentionService.prune folds that in.
CREATE TABLE IF NOT EXISTS watched_flight (
    profile_id    TEXT NOT NULL,
    flight_number TEXT NOT NULL,
    flight_date   TEXT NOT NULL,     -- yyyy-MM-dd, Swedish local date of the board
    airport       TEXT NOT NULL,
    label         TEXT,
    updated_at    INTEGER NOT NULL,
    PRIMARY KEY (profile_id, flight_number, flight_date, airport)
);

-- Signed-in browsers (section9-hq #577), so a deploy does not sign everyone out.
-- Written only with sign-in on. `id_hash` is the SHA-256 of the cookie's random
-- 256-bit value, never the value, so a leaked row is no use as a cookie; whose
-- session it is, is the profile id alone. Limits, the per-profile cap and the
-- prune are in ProfileSessions; an account delete removes the rows. Deleting
-- every row signs everyone out.
CREATE TABLE IF NOT EXISTS profile_session (
    id_hash      TEXT PRIMARY KEY,
    profile_id   TEXT NOT NULL,
    created_at   INTEGER NOT NULL,   -- sign-in: the absolute limit counts from here
    last_used_at INTEGER NOT NULL    -- the idle limit counts from here; written at most hourly
);
CREATE INDEX IF NOT EXISTS idx_profile_session_profile ON profile_session (profile_id);
