# CLAUDE.md

Agent brief for flight-tracker: one Spring Boot JVM (REST, WebSocket and
the pollers), SQLite, and a vanilla TypeScript + MapLibre GL frontend bundled
into the same jar. `README.md` covers the architecture.

## Invariants

- **`flight_position` is append-only.** Never update rows. The only delete
  is the 72h retention prune in `PositionRetentionService`. `UsageService`
  (`/api/usage`) derives distance and airborne hours from the full history.
- **Migrations are additive and backward-compatible for one release.**
  `backend/src/main/resources/schema.sql` runs at startup
  (`spring.sql.init.mode: always`) and there are no down-migrations: a
  rollback lands the previous jar on the already-migrated SQLite file. So add
  nullable columns or new tables; never drop, rename or retype a column, and
  never add a `NOT NULL` column without a `DEFAULT`, within the rollback
  window — the old jar would keep failing its INSERTs while `/api/health`
  (`SELECT 1`) still reports healthy. `SchemaMigrationGuardTest` fails the
  build on any of those; a deliberate exception needs an
  `-- additive-migrations: allow <reason>` comment on the line immediately
  above (or inline with) the statement.
- **New position sources implement `FlightDataAgent`**
  (`backend/src/main/java/com/flighttracker/service/agent/`) as a
  `@Component`. `AgentOrchestrator` gets every one injected, so don't wire
  a source in by hand.
- **Live state is in memory** (`service/live/LiveStateStore`), not a table.
  WebSocket pushes go through the in-process `PositionsPersistedEvent`
  (published by `PositionPersistenceService`, consumed by
  `LiveFeedBroadcaster`).
- **Routes are keyed by callsign and checked against the position:** always
  ask `CallsignRouteService.routeFor(icao24, callsign)`, which gives a route
  only when the live aircraft is, or earlier on this flight has been, somewhere
  that route could take it (`RouteFit`, and `FlightLegs` for the memory). They come from the VRS standing-data file that
  `RouteFileUpdater` keeps next to the database, in memory as a `RouteBook`.
  The `callsign_route` table is no longer read or written. The `aircraft`
  table's `origin_*`/`destination_*` columns are legacy.
  `AircraftEnrichmentService` writes them as null, and `AircraftController`
  overrides them with the callsign route (`withRoute`). Don't read them.
- **WebSocket wire format: one `LiveFrame` JSON per frame**
  (`LiveFeedBroadcaster`): marker fields only, no altitude/speed/vertical rate (the selected plane polls those). `blackbox-tests/live-feed.test.js` and the
  frontend depend on it.
- **`/api/health` `version` is the git SHA** (`-Dgit.sha` → build-info →
  `HealthController`). `deploy/hetzner/deploy.sh` waits for exactly that
  value before declaring a deploy healthy.
- **One theme, cyberpunk.** Its tokens live in
  `frontend/src/components/FlightMap.css` (`:root[data-theme="cyberpunk"]`
  over the `:root` defaults; `index.html` sets the attribute). Use the
  `var(--…)` tokens; don't add new hard-coded colours.
- **The map is one MapLibre GL map** behind the `FlightMap` adapter in
  `frontend/src/map/map.ts` (no Leaflet). The app speaks Leaflet zoom units
  (256 px tiles): app zoom = MapLibre zoom + 1. Only the adapter converts;
  nothing else touches the GL map's zoom. Zoom is fractional, so round it
  wherever it is a key or an index (view caches, prefetch, icon sizes);
  requests use whole levels. Tests reach the adapter as `._flightMap` on
  `.map-container` (`tests/helpers.ts` `withMap`).
- **Planes and airports are GL layers, not DOM** (`map/planes.ts`,
  `ui/defaultAirports.ts`; images drawn from the theme tokens). Which
  planes are drawn is `map/drawSet.ts` `pickDrawSet` + `declutter.ts`
  (MapLibre symbol collision can't apply its rule, see the Stage C log in
  `docs/agent-tasks/maplibre-native-progress.md`); the layers draw that
  set and `setData` only when it changed, never per frame. Clicks go
  through the adapter's hit test (`addHitTarget`). Tests read what was
  drawn with `renderedPlanes()` / `renderedAirports()` (helpers.ts), never
  DOM selectors.

## Environment

- Backend: Java 21 + Maven.
- Frontend and blackbox tests: Node 24, as in CI (`frontend/.nvmrc`).
  Cloud sessions ship Node 22, which builds and tests identically.

## Running things

These are the same commands as `.github/workflows/build-deploy.yml`.

```bash
# Frontend: build, then the Playwright suite against a mocked API
# (every request is served from frontend/tests/fixtures/; no backend needed)
cd frontend && npm ci && npm run build
npm run test:e2e
npm run test:perf        # tests/perf.spec.ts, @perf tag, one worker; its own CI step
npm run test:scenarios   # tests/scenarios/, @scenario tag, one worker; its own CI step (~3 min)

# Backend (+ -Pwith-frontend to pack frontend/dist into the jar)
cd backend && mvn -B verify -Pwith-frontend

# Blackbox: run the jar, reopen the poll window, run the suite
FLIGHTTRACKER_DB_PATH=/tmp/ft.db SERVER_ADDRESS=127.0.0.1 TRUST_LOCAL=true \
  FLIGHTTRACKER_ROUTES_DOWNLOAD=false \
  java -Xmx512m -jar backend/target/flight-tracker.jar &
# wait for: curl -fsS http://127.0.0.1:8080/api/health
curl -sf -X POST http://127.0.0.1:8080/api/agents/restart
BASE_URL=http://127.0.0.1:8080 node --test 'blackbox-tests/**/*.test.js'
```

**Several checkouts on one machine:** Playwright reuses whatever server is
already on its port (5174 dev, 4173 preview), even another checkout's. Give
each checkout its own `PW_PORT` (e.g. `PW_PORT=5391`: dev server on 5391,
preview on 5392; see `frontend/tests/ports.ts`).

**Cloud sessions:** the SessionStart hook (`scripts/cloud-setup.sh`)
installs the toolchain. Playwright's browser CDN is unreachable from the
cloud, so the hook exports `PW_CHROMIUM_PATH=/opt/pw-browsers/chromium`,
and `playwright.config.ts` launches that browser. If Playwright says
Chromium is missing, run `export PW_CHROMIUM_PATH=/opt/pw-browsers/chromium`;
on a VPS agent sandbox that has only Playwright's headless shell, point it at
that instead —
`export PW_CHROMIUM_PATH=$(ls -d ${PLAYWRIGHT_BROWSERS_PATH:-/opt/ms-playwright}/chromium_headless_shell-*/chrome-headless-shell-linux64/chrome-headless-shell | head -1)`
(see docs/cloud-agents.md).
`tests/production-build.spec.ts` fetches from `tiles.openfreemap.org`,
which is blocked in the cloud, so expect that one failure there. Don't run
`playwright install`.

## Writing tests that don't flake

CI runs two workers on four shared vCPUs with software WebGL, so every
timer in a test lands late sometimes. Flaky failures there were all one
shape: sleep a fixed time, then assert once on something still changing.

- **Start with `waitForMapReady(page)`**, not `.map-container`: until it
  the opening view can still move the map and add its own request.
- **Wait for the state, not a duration**: `expect.poll`,
  `expect(async () => …).toPass()`, `settledBox()` for a panel that
  re-renders or animates. A fixed sleep is fine only before asserting that
  something did *not* happen.
- **The app's own timeouts** (opening view 1.5 s, basemap cap, prefetch
  600 ms) can beat a mocked response on a busy machine: `freezeClock(page)`,
  then `page.clock.runFor`. Nothing renders while it stands still.
- **Count requests per view and level** (`trackRequests`, `overviewLevel`,
  `requestCentreLon`), not totals. Drive views far from the opening one
  (Stockholm) when the cache matters.
- **Mocks agree the way the server does**: every endpoint serves an
  aircraft's estimated position, not one the raw report and another the
  estimate.
- Before handing back a new or changed test, run it under contention:
  `npx playwright test <file> --repeat-each=5 --workers=4`.

CI retries a failed test once (`playwright.config.ts`). One that passes
on the retry doesn't fail the build but shows as a "flaky" annotation on
the run: find its race rather than leaving it to the retry.

## UI testing browser: Helium, never Vivaldi

Vivaldi is the human's daily browser, so never launch or automate it.
Helium is the browser for agent-driven UI testing on the human's machines:

```bash
cd frontend && npx playwright test --config=playwright.helium.config.ts
```

`playwright.helium.config.ts` checks `$HELIUM_PATH` first, then common
per-OS install paths, and runs one worker. If Helium is installed somewhere
else, set `HELIUM_PATH` rather than editing the config. Cloud sessions use
the bundled Chromium instead (see above).

## Where agents run

- `docs/cloud-agents.md`: cloud sessions vs. `@claude` in GitHub Actions.
- `docs/agent-tasks/`: queued briefs. "Do `docs/agent-tasks/<file>.md`".
- `docs/multi-agent-workflow.md`: several local agents in parallel.

## Guardrails

- Work on a branch and open a PR. **Never push to or merge into `main`**:
  a push to `main` deploys to production.
- Never put deploy keys or Cloudflare tokens anywhere an agent runs.
- A change is ready to hand back when CI is green on the pushed head. CI
  runs every suite: frontend `test:e2e`, `test:perf` and `test:scenarios`,
  the backend, and blackbox. `test:e2e` skips the `@perf` and `@scenario`
  tests, but the scenario journeys assert on what the map draws (e.g. cluster
  icons), so a UI change can leave them red while `test:e2e` is green. The
  browser tests run in parallel jobs (`frontend-tests (…)`: `test:e2e` in four
  shards, perf and journeys in a fifth); the `frontend` job is green only when
  the build and all of them are. A failed shard's traces are its
  `failed-tests-e2e-N` artifact; repeat it locally with
  `npm run test:e2e -- --shard=N/4`. `blackbox`, the check `main` requires,
  always runs and fails at once when an earlier job did not succeed.

## Pushing, CI and merging

The code must always be safe on origin. GitHub Actions is where the full
test suites run: offload to it, but don't flood it.

- **Push often, but never a commit you know will fail.** `build-deploy.yml`
  runs on pull requests and on pushes to `main`, nowhere else.
  - **Expected to pass** (fast local checks green): push to the PR branch,
    and CI runs.
  - **Known broken or half-done:** push to a branch with no PR, `wip/<topic>`.
    It is backed up on origin and runs no CI. Move it to the PR branch once
    it passes the fast checks.
- **Locally, run only the fast checks for what you changed:** `npm run build`
  (typecheck), the changed Playwright spec, and the changed backend test
  class (`mvn -B -q test -Dtest=ClassName`). Leave the full suites to CI.
  The cloud sandbox's software WebGL makes local `test:perf` unreliable anyway.
- **Push to a PR branch once per finished piece of work, not after every
  edit.** Each push starts a ~12 min run and cancels the one still running on
  that branch.
- **Never merge unless CI is green on the head.** Agents never merge; the
  human does.
