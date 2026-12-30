# Flight Tracker

A single process polls live flight-position sources, writes every report to
an append-only SQLite history, and a map shows live traffic and lets you
trace an aircraft's recent route. Tracking is global: an always-on sweep
(`AgentOrchestrator.pollGlobalSweep`) keeps the database current for every
aircraft worldwide, while a separate, more frequent poll targets whatever's
actually on someone's screen (`ViewportService`, in-memory), plus a 10 km band
around it so a plane leaving the view is reported once more instead of freezing
at the edge (left out when it would cost more OpenSky credits) — the map only
ever fetches/renders what's within its current viewport, not the whole
world at once. Because every historic position is kept (72h retention), the
`/api/usage` endpoint derives distance flown and airborne hours for any
time window of up to 24 h straight from the position history — no separate
"usage" table to keep in sync.

## Stack
- **Backend**: Java 21 / Spring Boot, one process — REST, WebSocket and the scheduled `FlightDataAgent` pollers all in one JVM (no Spring profiles). Live aircraft state (`LiveStateStore`) is an in-memory map, not a DB table; only the persistent position history and a couple of restart-surviving counters (`app_state`) touch the database. Real-time updates to WebSocket clients go through an in-process Spring event (`PositionsPersistedEvent`), not cross-process coordination.
- **Database**: SQLite (WAL mode), one append-only `flight_position` table plus `aircraft`/`airport`/`app_state`
- **Frontend**: Vanilla TypeScript + MapLibre GL (one map: basemap, airports, trail and planes all drawn as GL layers), Vite — no framework

## Run it locally

One process now — it does everything (`api` and `agent` are no longer separate roles).

```bash
# 1. Environment (Neovim, Claude Code, Codex, Gemini CLI) — see setup-cachyos.sh
./setup-cachyos.sh

# 2. Backend
cd backend
mvn spring-boot:run   # REST + WebSocket + pollers on :8080, SQLite file at ./data/flighttracker.db

# 3. Frontend
cd frontend
npm install
npm run dev
```

Open http://localhost:5173 — the map opens centred on London, then reports its own viewport as you pan/zoom (see `ViewportService`),
which is what the frequent "hot" poll targets from then on. That's
independent of the always-on global sweep
(`flighttracker.agents.global-sweep-interval-seconds`), which keeps the
database current everywhere regardless of what anyone's looking at.

Building, testing and sending a PR: see [CONTRIBUTING.md](CONTRIBUTING.md).

## Where the map opens

The map opens on the view you last settled on (kept in the browser, not saved
while an aircraft is selected or with no airport within 400 km of its centre;
also ignored if a complete world summary shows next to nothing around it).
Without one it opens around the visitor: the browser's
fix if already allowed, else the server's location, else London. In a quiet
area it stays there, zoomed out. `GET /api/geo`
(`GeoLocator`) reads Cloudflare's visitor-location headers: `cf-iplatitude` /
`cf-iplongitude` (header names are case-insensitive) when the zone's **"Add
visitor location headers"** managed transform is on (Cloudflare dashboard:
Rules > Settings > Managed Transforms, or Rules > Transform Rules > Managed
Transforms in the older layout); that transform also adds `cf-ipcity`,
`cf-ipcountry`, `cf-ipcontinent`, `cf-region`, `cf-region-code`,
`cf-metro-code`, `cf-postal-code` and `cf-timezone`. Otherwise `cf-ipcountry`,
which is only sent when the transform or the **Network > IP Geolocation**
toggle (country only) is on, mapped to the country's capital. The result is coarse (rounded to 0.1 degree),
never stored or logged, and answered `no-store`. With no headers (local dev)
it returns 204 and the frontend keeps its default view (London). Coordinates
within 0.5 degrees of 0,0 count as unknown. The
frontend fetches it alongside the world traffic summary under the same short
boot timeout, so it never delays the boot screen (`applyOpeningView` in
`map/openingView.ts`, `map/initialView.ts`). A VPN shows its exit location.

When the visitor has already allowed location for the site (it is never
asked for at start), the browser's own rough fix (low accuracy, Wi-Fi/IP,
up to 10 minutes old, under the same timeout) beats that guess: it replaces
`/api/geo`'s location, and moves a saved last view that is more than 50 km
away (`coarseFix` in `map/openingView.ts`). It stays in the browser.

## Favorites and watched flights

What favorites (routes and aircraft) and the Watch list are depends on whether
the server offers sign-in (see "Optional sign-in"):

- **Sign-in off:** they work for everyone and are stored in the browser only;
  nothing about them reaches the server.
- **Sign-in on, signed in:** they belong to the profile on the server, and each
  change is sent there. A change that cannot be sent waits in the browser and
  goes later; a failing server never hides a list.
- **Sign-in on, signed out:** there are none. The favorite and Watch buttons
  stay, but open the sign-in menu and save nothing.

```mermaid
flowchart TD
  L[Page load] --> P{Server offers sign-in?}
  P -- "no answer" --> K[Go by its last answer here;<br/>never one: as off] --> P2{Offered?}
  P -- no --> OFF[Browser-only lists, for everyone]
  P -- yes --> S{Signed in?}
  P2 -- no --> OFF
  P2 -- yes --> S
  S -- no --> ASK[No lists; the buttons ask to sign in]
  S -- yes --> ACC[The account's lists]
  ACC --> Q{Lists here that<br/>no account has?}
  Q -- yes --> ADD[Ask: add to this account, or remove?]
```

If sign-in is switched off while somebody is signed in, their lists stay in the
browser and changes wait there until it is on again. What was set aside (next
paragraph) is shown again meanwhile: nobody can be asked about it. A page can lag a switch by
the five minutes `/api/auth/providers` is cached.

Lists that no account has are never added to one unasked. They are what a browser
saved while sign-in was off, and what an account never got when its session
ended (additions still unsent when it expired, or was ended elsewhere). They are
set aside, unseen, and whoever signs in there is told how many there are and
asked whether to add them to their account or remove them. Closing the question
changes nothing, and it is asked again at the next visit. An account without room
for all of them takes the newest that fit (routes and aircraft in turn: the lists
hold no times), and the rest stays set aside until it is removed. So does
everything when the server does not answer.

Nothing in the browser is replaced before it is set aside. If the browser refuses
to store that (its storage is full), the account is not opened: the lists stay as
they are, the menu says so, and it is tried again later.

Signing out (or deleting the account) removes the account's lists from the
browser, after sending what was still waiting. If some of it could not be sent, a
confirm view replaces the menu, with staying signed in first; only its button
named for the loss drops anything. Deleting the account asks in the same view.

Signed in, the browser's lists are a cache in `localStorage`
(`frontend/src/persist.ts`); with sign-in off they are the only copy. Browsers may
clear it: Safari does after seven days without a visit.
Earlier versions also copied each list
into a cookie (`ft_…`). Cookies go along on every request, so the page now
removes those at start, after saving a list only the cookie still holds.
`server.max-http-request-header-size` is 24 KB so that a browser with three
full ones can still load the page that removes them.

The login API (see the comment above the `profile` table in `schema.sql`) caps
what a profile may store. These are the caps in
`backend/.../profile/ProfileLimits.java`, checked in the repositories before
anything is written (nothing is truncated):

- a favorite's `data` is at most **2048 UTF-8 bytes**, and must be a JSON
  **object** — the `FavoriteRoute` / `FavoriteAircraft` JSON the frontend
  already speaks. A bare scalar, an array or JSON `null` is rejected as
  invalid, because nothing the frontend stores is anything but an object;
- a profile holds at most **200 favorites** and **50 watched flights**;
- the label, item-key, flight-number and airport limits (80, 32, 16 and 8)
  count **UTF-16 chars** (`String.length()`, so one emoji counts as two),
  unlike `data`'s byte count.

Favorites have their own ✕ controls in the Favorites panel; watched flights, in
the search panel's "Watched flights" list.

## Flights at an airport

Clicking an airport's dot or its code opens its sheet. The code wins over a
plane parked on it, a dot wins over a neighbouring airport's code, and on a
phone the target is at least 44 px where no plane is in the way. "Search by
airport", from two characters, also lists the airport itself first
(`GET /api/airports/search?q=`: an exact code, else the best match on name or
city, busiest first; own data, no provider call; 600 lookups an hour per
client, then a 429). Letters match without their accents ("Malmo"), and other
common names of a city ("Gothenburg", "München") come from our own short list,
`backend/src/main/resources/airport-other-names.tsv`; add a missing name there.
A well-known city's name ("Lima", "London", "Paris") is always its main airport,
from `airport-main-cities.tsv` beside it, however busy another place of that name is.
A text that is both an ICAO code and another airport's city ("Kobe", "Palu") is
the city. Choosing the airport from the search also moves the map there and, like
choosing a plane, ends following your own location; clicking an airport on the
map leaves the map where it is. The sheet has **Arrivals**, then **Departures**: the
flights the tracker sees right now whose route it knows, not the airport's
timetable. `GET /api/airports/flights?code=<IATA or ICAO>` serves them
(`AirportFlightsService`) from the in-memory live state and the routes already
known per callsign, so it never calls a provider:

- `departures` and `arrivals` hold at most 20 flights each; `departureCount` and
  `arrivalCount` count them all. Arrivals come soonest to land first, by
  `etaMinutes`: the ETA the plane's own panel shows (`EtaEstimate`), null when it
  isn't known, and those come next. Departures come nearest first. In both lists
  what is on the ground comes last.
- A plane not heard from for 10 minutes keeps its place by the estimate, but the
  sheet says "In the air, last heard 30m ago · ETA about 9m" instead of an ETA. One nothing has
  been heard from lately, and that by the estimate has reached the airport, is
  `due`: "Should be landing, last heard 4m ago". It comes first of all, and after
  10 minutes below those with an ETA. At most 5 of them
  are listed, the last heard from first, so that lost reception around an airport
  doesn't push out the flights still heard. The limit of 20 never cuts those five
  (up to 30 minutes, when the app takes a silent flight to be over) but the far end.
- The rows don't change places while a finger, the mouse or the keyboard's focus
  is on the lists, nor for 2 seconds after.
- Each flight has its position, `onGround`, `atAirport` (within 10 km of the
  airport), `landed` (down according to a provider or our estimate, though last
  heard from in the air) and the ICAO code, IATA code and name of both ends.
- Only aircraft heard from in the last 2 hours count, or for longer while they are
  still on their way (see `QUIET` below), and a departure that is on
  the ground somewhere else has landed and is left out. So is a flight
  back to the airport it left.
- One airport's answer is reused for 15 s, and a client gets 300 requests an
  hour (429 with `Retry-After` above that). An unknown code is 404, one longer
  than 8 characters 400.

An open sheet asks again once a minute while the page is visible.

**What a flight is doing** is decided in one place, `FlightStates`, and sent as
`flightStatus` (`state`, `airport`, `lastHeardAt`) with the schedule search, the
live search, the airport's flights and a plane's `/status`. The words for it are
in one place too, `frontend/src/ui/flightStateText.ts`, so the search, the
watched flights, the airport sheet and the plane's panel always agree. A link to a
flight uses it too, to tell whether the flight is still in the air:

| `state` | Text | When |
|---|---|---|
| `NOT_LEFT` | the timetable's own status ("not airborne yet" in the watched list) | no plane is known for the flight |
| `ON_GROUND` | On the ground at ARN | reporting from the ground, before or after the flight |
| `IN_AIR` | In the air now | heard from in the last 10 minutes |
| `QUIET` | In the air, last heard 3h ago | silent, and not yet due at its destination |
| `SHOULD_BE_LANDING` | Should be landing, last heard 4m ago | silent, and by the estimate at its destination |
| `LANDED` | Landed | a provider or our estimate says it is down |
| `UNKNOWN` | Last seen at ARN 4h ago | silent for over 2 hours, and due or with no ETA |

**When a silent plane leaves the map** follows from the same states
(`FlightStates.onMap`), for the map, the count of planes and the airport lists
alike. For 2 hours after its last report every plane stays. After that one last
heard in the air stays only as `QUIET`: its route is known and it should not have
landed yet. 12 hours without a report is the limit for all of them (24 hours on
the ground). When a plane leaves the map, the estimate of where it is goes too:
the search still finds it ("Last seen 3h ago"), and it opens, like a favourite, a
shared link with the flight's time in it or a panel left open, where it was last
heard from. (A link without a time says that an overdue flight isn't being tracked
now.) A watched
flight's plane is drawn there too. The next report puts it back, and the time
without reports is a dashed line in its trail. Zoomed out, where planes are
grouped, every plane silent for 2 hours is left out.

The timetable's status is shown alone only for `NOT_LEFT`; for the others it adds
what the plane can't tell, such as "Boarding", "Cancelled" or the landing time.
A landing time that comes while we still count the plane as in the air is given as
the timetable's: "Should be landing, last heard 4m ago · timetable: landed 14:05".
A watched flight's landing notice (`VITE_NOTIFY`, off by default) goes by the
airport the plane is down at: its destination, or another one by name ("landed at
GOT instead of ARN"), and never the airport it left from or one we can't tell.
`FlightStatesTest` has the rules as a table, `frontend/tests/flight-state.spec.ts`
the texts in every place.
`/api/flights/search` returns the same route fields (null when the route isn't
known), which the search results show.

`/api/flights/search?q=` finds live planes by callsign (`BAW784`), flight
number (`BA784`; `IB265`, `IBE265` and `IBE0265` are the same flight), registration (`SE-ROA`), type as people say it (`A380`,
`747`, `Dreamliner`) and airline (`Emirates`), and returns `registration`,
`model` and `operator` too, each null when it isn't known. It answers from
memory and our own tables and never calls out. Type and registration cover
nearly every plane in the air ([where from](#where-types-and-registrations-come-from)). A variant (`737-800`) also finds the names with a
customer's code in them (`737 8JP`); those rules are in `AircraftTypes`. The very
flight or callsign typed comes first. Airline names and codes are in
`backend/src/main/resources/airlines.tsv`: add a missing one there. Text that
can't be a flight number doesn't read the schedule boards.

## Where positions come from

Aircraft positions come from [The OpenSky Network](https://opensky-network.org),
whose terms ask to be named. Visitors see that, as a link, on the loading screen
("Aircraft positions: The OpenSky Network") and under the counts at the top right
("Data: OpenSky"). Both are part of the page itself (`ui/openSkyCredit.ts`), so
they are there in the installed app and without a connection too. Keep them when
changing either.

## Where routes come from

Origin and destination come from the
[VRS standing data](https://github.com/vradarserver/standing-data), a public
list of callsigns and their airports under
[CC0 1.0](https://github.com/vradarserver/standing-data/blob/main/LICENSE). The
app uses the packed `routes.csv.gz` of its hourly mirror,
[adsblol/vrs-standing-data](https://github.com/adsblol/vrs-standing-data) (also
CC0). CC0 asks for no credit; it is named here because it deserves one.
Types and registrations have a section of their own below; the operator still
comes from adsbdb.

```mermaid
flowchart LR
  M[Mirror: routes.csv.gz] -->|once a day, only if changed| U{Whole, right format,<br>not much smaller?}
  U -->|no| K[Keep the current routes]
  U -->|yes| F[vrs-routes.csv.gz<br>next to the database]
  F -->|also at every start| R[RouteBook in memory]
  R --> P{Does the route fit where the<br>aircraft is, or has it fitted<br>earlier on this flight?}
  P -->|yes| S[Route shown]
  P -->|no, or unclear| N[No route]
```

- **Fetching** (`RouteFileUpdater`). One conditional request a day, about 5 MB
  when the file has changed. A new file must be complete, have the expected
  header, at least 300,000 callsigns, at most 1% unreadable lines, and at least
  80% as many callsigns as the current one; otherwise the current routes stay.
  They also stay when the file is over about twice today's size in any way: 10 MB
  packed, 40 million characters, 160 in one line, 1.3 million callsigns, 2.6
  million airports on all lines together or 8,000 different ones. The limits are
  at the top of `RouteBook`; raise them when the real file comes near.
  When the mirror can't be reached, or a download is cut off, the app carries on
  with what it has and asks again in an hour; with no routes at all yet it asks
  again after 2 minutes, then 4, 8, 16 and 32. A restart reads the saved copy and needs no network.
  If the app stopped while reading a new file (`vrs-routes.csv.gz.reading` is
  there), it asks again a day after that, or an hour when it has no routes.
  `FLIGHTTRACKER_ROUTES_DOWNLOAD=false` stops the requests.
- **Looking up** (`RouteBook`). By the callsign as sent. Iberia, Korean Air and
  others pad the number with zeros (`IBE0265`) where the file has none
  (`IBE265`), so a callsign that isn't found is looked up without them, also with
  letters after the number (`IBE05SA`, `IBE5SA`).
  The search follows the same rule. The file lacks many of Jet2's and Transavia
  France's routes, so many of their flights show none.
- **Checking** (`RouteFit`). A leg fits when flying via the aircraft's position
  is at most 1.2 times the direct distance plus 100 km, or 1.5 times on a leg
  of 5,000 km or more, as flights between Europe and East Asia go far round. On
  the ground it must be within 100 km of one of the leg's airports. If several
  legs of one callsign fit (a stop on the way, or out and back), climbing or
  descending beside the stop decides, otherwise the heading; if neither can,
  there is no route. An airport that isn't in
  `airports.tsv` never fits.
- **Remembering** (`FlightLegs`, in memory). A leg that has fitted holds for the
  rest of the flight, also on the ground after landing. It ends with a new
  callsign, the next take-off, a landing somewhere else, 30 minutes of flying
  somewhere else, or a silence long enough to have landed and left again. After
  a restart the first report decides alone.
- **No route in the file.** Opening such an aircraft may ask OpenSky about that
  one aircraft, at most 60 times per UTC day
  (`flighttracker.agents.opensky.route-lookups-per-day`), so that landing checks
  always have credits left. The day's count is kept in `app_state`, so a restart
  does not start it over.
- **Removing the earlier routes** (`SavedAdsbdbRouteCleanup`). Routes saved
  before this file was used are no longer read, but stay in the database until
  the app is started with `FLIGHTTRACKER_DELETE_SAVED_ROUTES=true`. That empties
  `callsign_route`, blanks the legacy route columns in `aircraft`, and blanks,
  once, the airport codes noted in `track_end_feature`. It is off by default and
  can't be undone, so take a backup first.

## Where types and registrations come from

From the [Mictronics Aircraft Database](https://github.com/Mictronics/aircraft-database):
about 458,000 aircraft by their 24-bit address, updated weekly. It is
under the [ODC Attribution License 1.0](https://opendatacommons.org/licenses/by/1-0/),
which asks for this notice:

> Contains information from [Mictronics Aircraft Database](https://github.com/Mictronics/aircraft-database)
> which is made available under the [ODC Attribution License](https://opendatacommons.org/licenses/by/1-0/).

The app shows it in the legend, and a short form with the map's other credits.

```mermaid
flowchart LR
  G[indexedDB_old.zip] -->|every three days,<br>only if changed| U{Whole, right format,<br>not much smaller?}
  U -->|no| K[Keep the current file]
  U -->|yes| F[mictronics-aircraft.zip<br>next to the database]
  F -->|also at every start| B[AircraftBook in memory]
  B --> D{Is the plane in it?}
  D -->|yes| S[Type and registration<br>shown and searched]
  D -->|no| A[adsbdb, when somebody<br>opens the plane]
```

- **Fetching** (`AircraftFileUpdater`, which shares its rules with the routes
  file in `DataFileUpdater`). A conditional request, about 4 MB when the file has
  changed. A new file must unpack completely, hold at least 300,000 aircraft and
  at least 80% as many as the current one, with at most 1% unreadable entries;
  otherwise the current one stays. Here too the limits are about twice today's
  size: 10 MB packed, 54 MB unpacked, 920,000 aircraft, 500 characters in one
  text, 5.4 million in all registrations and 850,000 in all different types
  (top of `AircraftBook`). The files are read one at a time,
  to keep the memory peak down. If the app stopped while reading a new file
  (`mictronics-aircraft.zip.reading` is there), it asks again three days after
  that, or an hour when it has no file. A download, of either file, that isn't
  finished after 5 minutes is given up and tried again like any failed one.
- **Names** (`AircraftTypeNames`). Our name for the ICAO code, from
  `backend/src/main/resources/aircraft-type-names.tsv` ("A20N" is "Airbus
  A320neo"), so a type always reads the same. For a code without one: the file's
  own description if it names the maker, else the code. Add a missing name there.
- **Not used:** the file's flags for military and "interesting" aircraft are not
  read.
- **adsbdb** is asked about a plane the file doesn't have, and for the operator
  when the callsign names no airline.
- **Going back.** `FLIGHTTRACKER_AIRCRAFT_FILE=false` neither fetches nor reads the
  file, and the app knows what adsbdb has told it, as before. Nothing from the
  file is written to the database.

## Optional sign-in

Off by default. With `FLIGHTTRACKER_PROFILE_ENABLED` unset or `false` no
profile endpoint is wired, and favorites and watched flights are kept in the
browser. Turned on, they need an account: a visitor signs in with Google or
GitHub and has them on every device.
Everything else works without signing in.

**What is stored:** the provider, a keyed hash (HMAC-SHA256 with
`FLIGHTTRACKER_SUBJECT_PEPPER`) of the provider's subject id, and the two
lists. Google is asked for the `openid` scope only, so it sends no email, name
or avatar. GitHub is asked for no scope, but its answer still holds the public
profile; only the id is kept. `/privacy` (`frontend/privacy.html`) says all this
to visitors: change it when what is stored, a cookie or a time limit changes.

**Sessions** survive a deploy and a browser restart. A completed login, and
nothing else, sets the cookie `__Host-FT_SESSION` (Secure, HttpOnly, SameSite=Lax,
30 days; plain `FT_SESSION` with `SESSION_COOKIE_SECURE=false`) to a
random value and stores that value's SHA-256 with the profile id and two
timestamps in `profile_session`; the value itself is never stored. A session
ends after 14 days without use, 30 days after sign-in at the latest, and at once
on sign-out or account deletion (which ends it in every browser). A profile has
at most 10; one more signs out the least recently used. A login under way during
a restart has to be started again. To sign everyone out, delete every row of
`profile_session`; a restart no longer does it.

| Endpoint | Does |
|---|---|
| `GET /api/auth/providers` | `{"enabled":false}` when the flag is off, else `{"enabled":true,"providers":["google","github"]}` (only configured ones); always 200, public, cached 5 min |
| `GET /oauth2/authorization/{google,github}` | start sign-in (302 to the provider); the provider returns to `/login/oauth2/code/{google,github}`, which redirects to `/` (`/?error` on failure, `/sign-in-elsewhere` in a browser that did not start it) |
| `GET /api/profile` | provider, account (an opaque tag, the same for one account always), favorites, watched (503 when the flag is off, 401 when signed out) |
| `PUT`/`DELETE /api/profile/favorite` | add or remove a favorite (PUT 200, DELETE 204) |
| `PUT`/`DELETE /api/profile/watched` | add or remove a watched flight (PUT 200, DELETE 204) |
| `POST /api/profile/merge` | first-sign-in union of the browser lists and the server lists |
| `GET /api/profile/export` | download everything stored, as JSON |
| `DELETE /api/profile` | delete the profile and end the session (204) |
| `POST /api/auth/logout` | sign out (204; 412 when `X-Profile-Account` names another account than the session's) |

With the flag off only `GET /api/auth/providers` and `GET /api/profile` (503)
exist; every other path above is absent.

**Cookies:** `__Host-FT_SESSION` (session); `XSRF-TOKEN` (readable, SameSite=Strict:
the SPA echoes it as `X-XSRF-TOKEN`); `__Host-FT_OAUTH_BIND` (Secure, HttpOnly,
SameSite=Lax, 10 min; plain `FT_OAUTH_BIND`, only on the callback path, with
`SESSION_COOKIE_SECURE=false`: it ties a pending sign-in to the browser
that started it, and is cleared when the callback is consumed). Writes under
`/api/profile` and `POST /api/auth/logout` need the CSRF token (403 without
it); a signed-out call is 401.
They also say which account they are for (`X-Profile-Account`, the `account` tag
from `GET /api/profile`): in another account's session, as when somebody else has
signed in from a second tab, they are 412 and change nothing. Without the header
they apply to the session's own account. Changes waiting in
the browser are sent only to the account they were made in.

**Limits:** 200 favorites, 50 watched flights, 2048 bytes per favorite (see
above); 120 requests per minute per profile (reading the profile, the export,
every PUT, DELETE of a favorite or watched flight, and merge); sign-out and
`DELETE /api/profile` together 120 per minute per client IP, in an allowance no
other request uses; sign-in paths (start and callback together) 20 per minute and 300 per day per
client IP, 50 sign-ins under way per client IP (a new one replaces the oldest)
and 1,000 in all, and 16 callbacks at a time in all. Each call to a provider gives up
after 3 s without a connection or 5 s without a whole answer; the login then
fails as `/?error`. Request bodies: 16 KiB, merge 512 KiB (413 above). Over a cap, or a
merge whose union is over one, the API answers 409; a bad row 400; over a rate
limit 429.

**Start-up check:** with sign-in on, the app refuses to start unless
`FLIGHTTRACKER_SUBJECT_PEPPER` and `FLIGHTTRACKER_RATE_LIMIT_PEPPER` are both set
(32 bytes or more) and, once a provider is configured, `FLIGHTTRACKER_PUBLIC_BASE_URL`
is an https address. A provider with only one of its two values set is not offered,
and the log says which value is missing.

Operators: the one-time setup is in `deploy/hetzner/README.md`.

## Health and monitoring

Two endpoints answer "is the box okay". Neither one touches OpenSky, so a
deploy or a monitor never fails, and a deploy is never rolled back, just
because the upstream is down or rate-limiting.

### `GET /api/health`

200 when the database answers a plain `SELECT 1`, 503 when it doesn't — the
body is the same either way. This is the endpoint
[`deploy/hetzner/deploy.sh`](deploy/hetzner/README.md) polls after every
deploy: it waits (up to 90 s) for `version` to equal the git SHA it just
shipped before calling the release healthy, and rolls back if it never does.
CI passes `-Dgit.sha=$GITHUB_SHA`; a build with no such property (a local
`mvn verify`) reports `"dev"`.

| Field | Type | Meaning |
| --- | --- | --- |
| `status` | string | `"UP"` or `"DOWN"` — mirrors `db` |
| `version` | string | the 40-char git SHA, or `"dev"` when the build had none |
| `db` | string | `"UP"`/`"DOWN"`, from the `SELECT 1` |
| `lastSweepAt` | string (ISO-8601) or `null` | when the last *productive* global sweep ran — a sweep that wrote rows. A skipped or empty cycle does **not** advance it: it is `null` until the first productive sweep, then freezes while sweeps are quiet |
| `lastSweepRows` | integer | rows the last productive sweep wrote; `0` until one has happened |
| `skippedSweeps` | integer | consecutive completed sweeps since then that wrote nothing; reset to `0` by a productive one |

```json
{
  "status": "UP",
  "version": "5f3c1b0e9a6d4c2f8b7a1e0d9c8b7a6f5e4d3c2b",
  "db": "UP",
  "lastSweepAt": "2026-11-07T09:12:44.318Z",
  "lastSweepRows": 842,
  "skippedSweeps": 0
}
```

An upstream outage is a legal state and shows up as *freshness*, not as
`DOWN`: the app is fine, the data is old. A fresh jar that has never had a
productive sweep (no network, OpenSky down) answers 200 with:

```json
{
  "status": "UP",
  "version": "5f3c1b0e9a6d4c2f8b7a1e0d9c8b7a6f5e4d3c2b",
  "db": "UP",
  "lastSweepAt": null,
  "lastSweepRows": 0,
  "skippedSweeps": 1
}
```

### `GET /api/health/sweep`

A monitor-only check of whether the global sweep is still producing data,
independent of the poll window and of OpenSky. **200** while the last
productive sweep is within **3× the sweep interval**
(`flighttracker.agents.global-sweep-interval-seconds`, default 360 s → 18
min), **503** once it has been quiet longer than that — or when no productive
sweep has happened yet. 3× rather than 1× on purpose: one slow or skipped
cycle (backoff, a transient DB hiccup) is normal; this only fires once the
sweep looks like it has actually stopped. It is deliberately not a deploy
gate: `deploy.sh` still waits only on `/api/health`'s `version`.

The same three numbers also appear under the `freshness` block of
`GET /api/ops/stats`, next to `aircraftSeenLast10m`.

## Deploying

GitHub Actions builds a single jar (backend + the built frontend bundled
in) on every push and deploys it to a Hetzner VM automatically on green
`main`, over SSH through Cloudflare Access — see
[`deploy/hetzner/README.md`](deploy/hetzner/README.md) for operating that
box (logs, restart, rollback, sqlite3 shell).

## Arrival confirmation providers

After a plane goes silent the estimator only *infers* that it landed
("Landed 92% (inferred)"). `backend/.../service/confirmation/` can turn that
into "Landed (confirmed · source)" and "At gate B14 (confirmed)" by asking an
arrival data provider for the actual touchdown and gate-in times. A provider
is one `@Component`, in one of two shapes; the framework does the rest, so each
provider gets the same protections:

- `ArrivalConfirmationProvider` (per flight): `lookup(ArrivalQuery)` asks about one flight, and the answer is cached by callsign. It declares `callCost()` (default 1) for plans that bill a lookup at several units.
- `AirportArrivalsProvider` (per airport board): `fetchArrivals(airport, boardDate)` returns the whole arrivals board for an airport and board date (the UTC date of the expected touchdown unless the provider overrides `boardDate`) as `BoardEntry`s (callsign, optional IATA flight number and registration, and an `ArrivalInfo`) plus the `costUnits` the call consumed (default 1). One fetch serves every candidate at that airport. The gateway caches boards per (provider, airport, UTC date) for `board-ttl-seconds`; a board is fetched only when a candidate at a covered airport needs confirming and there is no fresh one, never in the background. A provider may keep incremental state (a continuation token); the framework only sees boards. The service matches an aircraft in the cached board without a call, by trimmed upper-case callsign, else by registration (the aircraft table's, from adsbdb) when both sides have one.


- `ArrivalConfirmationService` picks the candidates every `flighttracker.confirmation.interval-seconds` (30): inferred landings, silent aircraft whose predicted touchdown has passed, and aircraft that landed within the last 2 h (for the gate). It makes at most one real call per provider per tick, and only to providers that cover the airport. A per-flight provider is skipped for an airport that an enabled board provider covers.
- `ConfirmationGateway` caches results (FOUND without a gate time 5 min, with one 12 h, NOT_FOUND 15 min; bounded), keeps a minimum interval between calls (`flighttracker.confirmation.min-interval-seconds`, 30), per-provider budgets in cost units (below) and backs off on throttling or failure, honouring Retry-After. All of it applies to both provider shapes.
- Budgets are per provider and counted in cost units, not calls: `flighttracker.confirmation.providers.<id>.daily-budget` (default: the global `daily-budget`) resets at UTC midnight, and `providers.<id>.monthly-budget` (default: unlimited) on the 1st (UTC). The counters are written through to the `app_state` table on every charge (one key per provider, `confirmation.budget.<id>`), so a restart cannot overspend a monthly quota. At 80% of a monthly budget one `degraded` phase line is logged.
- A confirmation is never downgraded by a later estimate, survives taxiing, and is cleared when the aircraft is seen airborne again. A confirmed touchdown also labels the Phase 2 training row, unless the provider's terms limit retention (`mayStoreLongTerm()` is false, as for AeroDataBox by default).
- An answer about an earlier landing of the same callsign is ignored: the service drops one whose landing time is more than `skew-tolerance-seconds` before the aircraft's last report, and the gateway does not serve a cached answer older than the expected arrival.
- A confirmed aircraft that is still waiting for its gate is asked about until `gate-wait-minutes` after touchdown, and after every unconfirmed one.

All keys are under `flighttracker.confirmation.` (defaults in brackets):

| Key | Meaning |
| --- | --- |
| `interval-seconds` (30) | How often candidates are picked |
| `min-interval-seconds` (30) | Minimum gap between two real calls to one provider |
| `daily-budget` (300) | Default daily budget per provider, in cost units per UTC day |
| `providers.<id>.daily-budget` (global `daily-budget`) | One provider's daily budget in cost units |
| `providers.<id>.monthly-budget` (unlimited) | One provider's monthly budget in cost units, per UTC month |
| `board-ttl-seconds` (300) | How long a fetched arrivals board is used before it is fetched again |
| `board-recheck-minutes` (15) | A candidate that a board had no (new) answer for, such as a GA aircraft, a callsign not on the board, or an aircraft still waiting for its gate time, cannot trigger another fetch of that board until this long after that board was fetched. It still matches fresher boards that other candidates' fetches bring in |
| `board-max-entries` (100) | Bound of the board cache; the least recently used board goes first |
| `cache-max-entries` (2000) | Bound of the gateway's result cache; the least recently used entries go first |
| `store-max-entries` (5000) | Bound of the in-memory confirmation store; the oldest confirmation goes first |
| `min-landing-probability` (0.5) | Lowest landing probability of a COVERAGE_LOST gap that is asked about |
| `on-ground-window-minutes` (120) | How long after touchdown an aircraft on the ground is asked about |
| `gate-wait-minutes` (45) | After this long since touchdown, a confirmed aircraft without a gate time is no longer asked about |
| `skew-tolerance-seconds` (300) | How far before the aircraft's last report (or expected arrival) a landing time may be and still count |
| `new-flight-grace-seconds` (120) | Grace between a confirmed touchdown and an airborne report that clears it |
| `max-retry-after-minutes` (60) | Cap on a provider's Retry-After |
| `mock.enabled` (false) | The mock provider |
| `mock.not-found-fraction` (0.2) | Share of callsigns the mock answers NOT_FOUND |

Each provider has its own `flighttracker.confirmation.<id>.enabled` flag. A
real provider reads its API key from an environment variable (for example
`FLIGHTTRACKER_CONFIRMATION_<ID>_API_KEY`), set from a GitHub secret and the
deploy environment, and the key is never committed. This section lists each
provider's variable once it is added. Swedavia FlightInfo (a board provider,
below) is the first real one; AeroDataBox (per flight, a global fallback) is the second. The
candidates and their limits are in
[`docs/agents/provider-research.md`](docs/agents/provider-research.md).

### Swedavia FlightInfo (`swedavia`)

`SwedaviaArrivalsProvider` reads the arrivals board of the ten Swedavia airports
(ARN, BMA, GOT, MMX, LLA, UME, OSD, VBY, RNB, KRN) with one
`GET {base-url}/{IATA}/arrivals/{yyyy-MM-dd}` per airport and day. Boards follow
the **local Swedish date**, so a touchdown is filed under its Europe/Stockholm
date (`AirportArrivalsProvider.boardDate`; other providers keep the UTC date).

- **Key.** Sign up at apideveloper.swedavia.se and subscribe to the FlightInfo
  product (free tier). In production set `SWEDAVIA_API_KEY` (and, because Swedavia
  rotates keys every 6 months, `SWEDAVIA_API_KEY_SECONDARY`) in
  `/etc/flight-tracker/env` on the VM, which the systemd unit reads through its
  `EnvironmentFile`; `deploy/hetzner/env.example` has the commented lines. The key
  is never committed. Without a key the provider is disabled (one INFO line at
  startup). A 401/403 fails that fetch (1 budget unit) and the next attempt, after
  the usual pacing, uses the other key. When every configured key has been
  rejected in a row the provider is off until the next UTC midnight (one
  degraded line says so; a 403 may also mean an exhausted quota).
- **Settings.** `flighttracker.confirmation.swedavia.enabled` (true),
  `.api-key`, `.api-key-secondary`, `.base-url` (`https://api.swedavia.se/flightinfo/v2`).
- **Budgets.** `providers.swedavia.monthly-budget: 9000` (headroom under the free
  10,000 a month; Swedavia blocks the rest of the month once it is exceeded) and
  `daily-budget: 300`. The gateway's 30 s minimum spacing between calls is well
  above the 2 s Swedavia asks for. A board is cached for `board-ttl-seconds` and
  serves every aircraft at that airport. A 429 backs off for its `Retry-After`
  (60 s if absent); a 400 (date outside the window, 7 days back to 90 ahead) is
  NOT_FOUND and is not fetched for dates more than 6 days back. When a daily or
  monthly budget runs out, one degraded line is logged per day (or month).
- **Midnight.** A touchdown near local midnight can appear on the next day's
  board, or under its scheduled date. The ground candidate re-keys on
  `landedSince`, so the worst case is a delay, not a missed confirmation.
- **Naming.** `SWEDAVIA_API_KEY` is a deliberate exception to the
  `FLIGHTTRACKER_CONFIRMATION_<ID>_*` convention: it matches the provider's own
  name for the key.
- **What it confirms.** `arrivalTime.actualUtc` becomes the touchdown time (an
  upper bound: the docs do not say whether it is touchdown or in-block). Swedavia
  has no at-gate status, so the aircraft is taken to be **at the gate when the
  first bag is on the belt** (`baggage.firstBagUtc`, an upper bound on in-block);
  the gate and terminal come from `locationAndStatus`. CAN, DEL and DIV never
  confirm a landing.
- **Not yet verified against the live API** (no key was available): the board's
  date semantics (local or UTC) and timestamp format, where `diIndicator` sits,
  what `actualUtc` means, the over-quota status code, and the real `to` block.
  See [`docs/agents/swedavia-api.md`](docs/agents/swedavia-api.md). The test
  fixtures in `backend/src/test/resources/swedavia/` are reconstructed, not
  recorded.

### AeroDataBox (`aerodatabox`)

`AeroDataBoxArrivalProvider` is a per-flight provider (via RapidAPI) that covers
any airport. It is the **global fallback**: the service does not ask it about an
airport that an enabled board provider covers, so with a Swedavia key it only
sees the rest of the world. One lookup is
`GET {base-url}/flights/{searchBy}/{callsign}?withAircraftImage=false&withLocation=false`
(the "nearest flight" variant, no date), with `X-RapidAPI-Key` and
`X-RapidAPI-Host`. The entry is chosen by arrival airport (and its `aircraft.modeS`
must not name another airframe), then nearest the expected touchdown; operator before
codeshare only separates entries within an hour of the nearest one.

- **Key.** Sign up at rapid.aerodatabox.com and subscribe to the free Basic plan.
  Set `AERODATABOX_API_KEY` in `/etc/flight-tracker/env` (`deploy/hetzner/env.example`
  has the commented line); never commit it. Without a key the provider is disabled
  (one INFO line at startup). A 401/403 fails the lookup and switches the provider
  off until the next UTC midnight (one degraded line says so).
- **Settings.** `flighttracker.confirmation.aerodatabox.enabled` (true), `.api-key`,
  `.base-url` (`https://aerodatabox.p.rapidapi.com`), `.host` (`aerodatabox.p.rapidapi.com`),
  `.search-by` (`Number`, or `CallSign`), `.record-training-labels` (false),
  `.found-recheck-minutes` (30), `.not-found-recheck-minutes` (180) and
  `.gate-wait-minutes` (0).
- **Budget.** Basic has 400 units a month and a lookup costs 2 units (`callCost()`),
  so `providers.aerodatabox.monthly-budget: 380` allows about **190 lookups a month**,
  with `daily-budget: 14` (7 lookups a day). Once the plan's units are spent the
  upstream rejects calls until it renews. The gateway's 30 s spacing is inside the
  plan's 1 request a second. A 429 backs off for its `Retry-After` (60 s if absent).
- **Spending the 7 a day.** Seven lookups are all a day allows, so the provider asks
  the gateway to spend them slowly. A flight it found but without a gate time is not
  asked again for **30 minutes** (`found-recheck-minutes`), a flight it does not know
  for **3 hours** (`not-found-recheck-minutes`), and once it has confirmed the landing
  the gate is not waited for (`gate-wait-minutes: 0`, against the global 45), because
  AeroDataBox rarely has a distinct in-block time. The gateway never goes below its
  own 5 min / 15 min, and other providers keep the defaults. So an arrived flight costs
  one lookup, an approaching one at most two an hour, and the day realistically
  covers about 7 different flights. Free of charge and without ending the tick: a
  callsign the API cannot take (empty, over 10 characters, odd characters) is skipped
  locally; a request that never got an HTTP response (refused connection, DNS) and a
  429 are refunded; a 400, 404 or 422 counts as "no such flight" and is cached like
  a 204. A 5xx keeps its charge, since the API may have billed it.
- **Attribution.** The free plan is non-commercial and must show a clearly visible
  AeroDataBox credit that links to https://aerodatabox.com; the UI shows it next to
  data from this provider.
- **Retention.** The terms (5.5) allow caching for 7 days at most on Basic. The
  in-memory caches are short and bounded, but a training label would be kept for
  `flighttracker.training.retention-days` (365), so this provider's answers do
  **not** become training labels unless `record-training-labels` is true
  (`ArrivalConfirmationProvider.mayStoreLongTerm()`).
- **What it confirms.** Only `status: Arrived` gives times: `arrival.runwayTime.utc` is
  the touchdown (else `revisedTime`), and `revisedTime` counts as the gate time
  (AT_GATE) only when a runway time exists and the revised time is later than it.
  Canceled, Diverted and CanceledUncertain never confirm a landing.
- **Not yet verified against the live API** (no key was available): whether
  `Number/<ICAO callsign>` resolves, the over-quota status code and headers, whether
  Basic blocks a `searchBy`, and a real response where `revisedTime` differs from
  `runwayTime`. See [`docs/agents/aerodatabox-api.md`](docs/agents/aerodatabox-api.md).
  The fixtures in `backend/src/test/resources/aerodatabox/` are reconstructed, not
  recorded.

To see the whole journey locally without a real feed, enable the mock
provider (deterministic from the callsign: touchdown on time, gate 8 minutes
later, about a fifth of callsigns not found, no external calls):

```bash
FLIGHTTRACKER_CONFIRMATION_MOCK_ENABLED=true mvn -f backend/pom.xml spring-boot:run
# or: -Dflighttracker.confirmation.mock.enabled=true
```

## Phase reporting

The backend process prints a one-line marker when what it's doing changes:

```
[phase:populating_data] global sweep
[phase:degraded] OpenSky rate-limited us (429), backing off 30s
```

[docker-monitor](../docker-monitor) used to read these out of the
container log stream so the portfolio's dashboard could show what this
stack is *doing* — plain "running" doesn't distinguish an agent mid-sweep
from an idle one, which matters most on a cold start, where the map is
legitimately empty for the first minute while `seedOnStartup` backfills.
Since the cloud migration, the app runs as a single process under systemd
(Hetzner) or directly (`mvn spring-boot:run`, local dev) — there's no
Docker container to read a log stream from either way anymore. The phase
markers themselves are unchanged (still plain stdout/journald lines); the
docker-monitor integration itself would need updating to tail a different
source if that dashboard view still matters.

`PhaseLogger` (`backend/.../observability/`) emits on transition only, so
the estimator's few-second refresh loop prints one line, not one per
cycle. The vocabulary and the rules are docker-monitor's — see its README
under "Phase reporting" — this repo is just one of the apps that speaks it.

Nothing here depends on docker-monitor running: with nobody reading them,
these are ordinary, fairly useful log lines.

## Where things live
- `backend/.../service/agent/` — the agent interface + orchestrator + the OpenSky implementation. Add a new source by adding one `@Component`.
- `backend/.../service/live/LiveStateStore.java` — in-memory live aircraft state (upserts, landed-streak logic, estimate clearing).
- `backend/.../service/FlightPhases.java` — the phase the panel shows (climbing, level, cruising, …), from the same report as the vertical rate beside it: a clear rate decides, near zero is level, and the altitude of the last three minutes settles the rest. "On ground" only when the report says so; no phase when it has neither altitude nor rate. Served with the position by `/api/flights/{icao24}/live`. Presuming a landing uses the altitude trend alone (`LandingAssessment`).
- `backend/.../service/UsageService.java` — turns historic positions into distance/airtime figures.
- `backend/.../service/enrichment/CallsignRouteService.java` — origin/destination per *callsign* (what a flight is), given only when it fits the aircraft's flight (`RouteFit`, `FlightLegs`); backs the dossier's route and the airport search. `RouteFileUpdater` keeps its data current. See [Where routes come from](#where-routes-come-from).
- `frontend/src/main.ts` — boot/wiring; `frontend/src/map/` — the MapLibre map and its adapter (`map.ts`, app zoom units, click hit-testing), planes as symbol layers (`planes.ts`), overlap hiding (`declutter.ts`: where planes overlap, only the first discovered is drawn; there are no clusters), route; `frontend/src/ui/` — one module per UI component (`panelHistory.ts` makes the browser's Back close the topmost dialog, drawer or panel; and keeps the address naming the open flight or airport; `openLink.ts` opens such an address, `share.ts` hands it on, `selection/link.ts` is its format, `selection/sharedFlight.ts` decides which flight a link means, from the hour it was shared in, and `selection/linkedFlight.ts` what became of that flight; `offlineBanner.ts` says when the server can't be reached; `bootScreen.ts` lifts the loading screen as soon as the first data and the basemap are in; `flightResume.ts` offers the flight that was open at the last visit, remembered by `selection/lastFlight.ts`); `frontend/src/units.ts` — metric or aviation units, chosen in the legend; design tokens are at the top of each component's adjacent `.css`.
- `frontend/public/sw.js` — the service worker: keeps the built app files (never API answers) so the app opens without a network; how it is updated and switched off is in [`docs/agents/pwa-install.md`](docs/agents/pwa-install.md).
- `frontend/src/map/gateIndex.ts` + `gateIndexData.ts` — the build-time OSM airport layout index (gates and remote/cargo stands per airport, generated by `scripts/build-gate-index.mjs` and fetched as its own chunk), so a provider-confirmed gate is placed at any zoom; the data is ODbL, © OpenStreetMap contributors.
- `backend/.../service/training/` — training data for a future landing model. `EstimatorAgent` hands each new coverage gap (an aircraft near the ground or near a landing candidate that went silent) to `TrainingDataService`, which writes one compact `track_end_feature` row, and a `track_end_label` row (landed or airborne) when the aircraft reports again or a provider confirms. `LandingModel` is the hook for the learned model (the default `NoLandingModel` changes nothing).
- Both training tables are kept `flighttracker.training.retention-days` (default 365) and pruned by `PositionRetentionService`, independent of the 72 h `flight_position` rule. Capture is controlled by `flighttracker.training.enabled`, `max-altitude-m` (default 4000), `capture-delay-seconds` (default 600: a gap is captured only once it has lasted that long) and `max-airborne-label-gap-minutes` (default 30: a longer airborne resume gets no label). Labels skew AIRBORNE until a confirmation provider is enabled, because a landed aircraft that never reports again is evicted without a label.
- `backend/.../service/confirmation/` — arrival confirmation: provider interfaces (per flight and per airport board), gateway (caches, pacing, budgets, backoff), the scheduled service, the confirmation store and the mock provider (see "Arrival confirmation providers").
- `backend/.../observability/PhaseLogger.java` — the phase markers above.
- `docs/neovim-basics.md` — Neovim primer for the config in `nvim/init.lua`.
- `docs/multi-agent-workflow.md` — running Claude Code, Codex, and Gemini CLI on this repo in parallel without them stepping on each other.
