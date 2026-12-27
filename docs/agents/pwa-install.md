# Installing Netwatch Skygrid as an app (PWA, #85)

The site can be installed to a phone's home screen and runs full-screen
(`display: standalone`). This note covers what ships, how to check it on a
real phone, and the production settings that matter.

## What ships

| Piece | File | Notes |
|---|---|---|
| Web app manifest | `frontend/public/manifest.json` | name **Netwatch Skygrid**, short name **Skygrid**, `start_url` and `scope` `/`, `display: standalone`. Colours are the cyberpunk tokens: `#050608` = `--color-bg` in `frontend/src/components/FlightMap.css`. |
| Icons | `frontend/public/icons/` | 192, 512, maskable 512, apple-touch-icon 180. Generated from the map's own plane dart (`PLANE_PATH` in `src/map/planes.ts`) by `npm run icons` (`scripts/generate-pwa-icons.mjs`). Re-run it if the mark or the cyberpunk tokens change. |
| iOS meta tags | `frontend/index.html` | `viewport-fit=cover`, `apple-mobile-web-app-capable`, apple-touch-icon, `theme-color`. No `apple-mobile-web-app-status-bar-style`: iOS 26.1+ deprecated `black-translucent` and draws a dark scrim over the status-bar area of an installed app, so the bar is left at its default (opaque, theme-coloured) style. |
| Service worker | `frontend/public/sw.js` | Keeps the app's own built files so it opens without a network (see below), satisfies Chrome's install-prompt requirement (a worker with a fetch handler must control the page) and gives #82's notifications `registration.showNotification()` on Android / installed iOS. Never touches `/api`, sign-in or map tiles. |
| File list for the worker | `frontend/scripts/offlineShell.ts` | Vite plugin: at the end of a build it writes the list of files, and a version hashed from their content and the worker's own, into `dist/sw.js`. On the dev server the list is empty and the worker keeps nothing. |
| Offline banner | `frontend/src/api/reachability.ts` + `src/ui/offlineBanner.ts` | "You're offline" / "Can't reach the flight server", while it lasts. A failed request is only a suspicion; `/api/health` settles it, asked again every 10 s. Once it answers, the map catches up by itself. |
| Install UI | `frontend/src/ui/installPrompt.ts` + `src/components/InstallPrompt.css` | Bottom-centre pill: "Install app" after `beforeinstallprompt` (Android/desktop Chrome), or the one-line Share > Add to Home Screen hint on iOS Safari. Dismissable and remembered in `localStorage`; hidden when already standalone and while a drawer/dossier is open. |
| Tests | `frontend/tests/pwa.spec.ts` | Manifest fields + every icon resolves as PNG; document links and iOS meta tags; worker registers, and keeps nothing on the dev server; install pill appears only after the event and remembers a dismissal; iOS hint; hidden in standalone. |
| Offline tests | `frontend/tests/offline-shell.spec.ts`, `offline-banner.spec.ts` | Two real builds served by a server the test deploys to, breaks and takes down: opens offline, a deploy replaces the shell, half a deploy doesn't, and the off switch. |

### What the worker keeps, and why a deploy is never held back

It keeps the built files (`/`, `/privacy`, `/assets/**`, icons, manifest) and
nothing else. API answers are left out on purpose: an old position shown as
live would mislead. So an app opened offline shows the map's own overlays and
the banner, but no planes and no basemap.

```mermaid
flowchart TD
  open[Page opened] --> net{Server answers?}
  net -- yes --> fresh[Page from the server, always the newest]
  net -- "no, or 502/503/504/52x" --> kept[Kept page, with its own kept files]
  fresh --> check{sw.js changed?}
  check -- no --> done[Nothing to do]
  check -- yes --> all{Every file of the new build fetched, and the page belongs to it?}
  all -- yes --> swap[New shell in charge; the one before it is kept, older ones go]
  all -- no --> stay[Previous complete shell stays; tried again at the next load]
```

- **A page comes from the network first**, so a deploy is on screen at the
  next load whatever is kept.
- **A build's files are kept together or not at all**, so a kept index.html
  always has its assets.

### Switching the worker off

Set `OFFLINE_SHELL` to `false` in `frontend/public/sw.js` and deploy. On each
browser's next visit the new worker deletes everything that was kept and lets
every request through untouched; installing and notifications still work. Don't
delete `sw.js` or its registration instead: that leaves the old worker running
on devices that already have it. On one device, clearing the site's data does
the same.

### What a rollback does to the worker

The page itself comes from the server, so an online visitor gets the
rolled-back build at the next load. The worker follows because the server
compares `sw.js` and the pages by content (`ETag`, `SpaWebConfig`), not by the
jar's time:

- **Browser last loaded a build with that `ETag`:** the next load installs the
  rolled-back build's worker and files, whichever jar it is. A jar from before
  the offline shell (#359) brings a worker that keeps nothing and intercepts
  nothing; the unused files stay until the site's data is cleared.
- **Browser last loaded an older build, #359's included:** those were sent with
  the jar's time only. If the rolled-back jar is also from then, it answers
  "not modified" to its own older time, and the newer worker stays, with its
  kept copy, until a newer jar is deployed.

So after a bad worker, check that the jar rolled back from is one with the
`ETag`. If it isn't, deploy a new build with the fix or the switch above.

## Manual check list for Petter

### Android (Chrome)

1. Open the production URL in Chrome. Wait for the map to finish loading.
2. The "Install app" pill should appear at the bottom once Chrome decides the
   site is installable (it may take a visit or two; Chrome also offers
   ⋮ > Install app).
3. Tap **Install app** (or ⋮ > Install app). Confirm the prompt.
4. **What should happen:** a **Skygrid** icon appears on the home screen. Open
   it: the app launches full-screen with no address bar, the map fills the
   display, and the bottom sheet / scale bar sit above the home indicator.
5. Dismissal: tap **Not now**, reload the page. The pill stays hidden (the
   browser's own ⋮ > Install app is still there if you change your mind).
6. Already installed: open the home-screen app. No install pill appears.

### iPhone (Safari only)

1. Open the production URL in **Safari** (Chrome/Firefox on iOS cannot add to
   the home screen).
2. A one-line hint appears at the bottom: *"Install on iPhone: tap Share, then
   Add to Home Screen."* Dismiss it with **×** if you like; it is remembered.
3. Tap **Share** (the square with the up arrow) → **Add to Home Screen** →
   **Add**.
4. **What should happen:** a **Skygrid** icon appears. Open it: full-screen,
   the status bar is a solid strip in the app's dark theme colour (no dim band
   over the map), and the map and bottom sheet clear the notch and the home
   indicator.
5. Already installed: opening from the home screen shows no hint or pill.

### Without a network

1. Open the site once with a connection and leave it for a few seconds.
2. Turn on airplane mode and open it again: the app opens, with "You're
   offline" at the top, no planes and no error page. A search says it can't
   reach the flight server.
3. Turn airplane mode off: within about ten seconds the banner goes and the
   planes and the map load, without a tap.

### Both orientations

Check portrait and landscape. The notch must not cover the top-left controls,
the tracked chip, or the legend; the home indicator must not cover the bottom
sheet, the scale bar, the attribution, or the install pill. Measured at
390 x 844 and 844 x 390 with simulated insets: no violations after the CSS
fixes (`env(safe-area-inset-*)` on the overlay stack, tracked chip, app header,
dossier panel, full-screen drawers, dock, and MapLibre's bottom controls).

## Production configuration to check

1. **Manifest MIME type.** The manifest is named `manifest.json` deliberately.
   Spring's bundled `mime.types` has no `webmanifest` entry, so a
   `.webmanifest` file would be served as `application/octet-stream` and Chrome
   would reject it. `.json` is served as `application/json`, which Chrome,
   Firefox and Safari accept for a manifest. If you prefer the spec name,
   rename it and register a servlet MIME mapping for `webmanifest` →
   `application/manifest+json` first.
2. **No-cache headers.** `SpaWebConfig` serves `/**` with `CacheControl.noCache()`
   with an `ETag` of the content and no `Last-Modified` (see "What a rollback does
   to the worker"), and `/assets/**` immutable. That covers `/sw.js` and `/manifest.json`, so a
   deploy's worker and manifest are revalidated on the next load. Do not add a
   long cache for either.
3. **Cloudflare Tunnel.** The app is served at the tunnel root, so `scope: "/"`
   and `start_url: "/"` are correct. HTTPS is provided by Cloudflare and is
   required for a service worker. If a Cloudflare Cache Rule ever caches
   "Everything", add a bypass for `/sw.js` and `/manifest.json` so worker
   updates are not delayed at the edge. The default "Respect Existing Headers"
   already leaves them uncached because the origin sends no-cache.
4. **CSP.** `SecurityHeadersFilter` sets the policy; `worker-src 'self'` and
   `connect-src 'self'` are what the worker needs. `manifest-src` falls back to
   `default-src`.
5. **Subpath deployments.** If the app is ever served under a path prefix
   instead of the tunnel root, update `start_url`, `scope`, the manifest
   `id`, and the worker registration path together.
6. **Theme changes.** `manifest.json` and the `theme-color` meta carry the
   literal `#050608` (`--color-bg`). If the cyberpunk token changes, update
   both by hand; JSON and meta tags cannot read CSS variables. The icon
   generator's `BG`/`MARK` constants also mirror the tokens.
