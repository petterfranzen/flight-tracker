# Operating the Hetzner box

One systemd unit, one JVM, one SQLite file. This is the day-to-day
cheat-sheet once the VM exists and CI has deployed at least once; setting up
the VM itself (Hetzner + Cloudflare Access + DNS) is Petter's hosting guide,
not this file.

Layout on the box:

```
/opt/flight-tracker/bin/deploy.sh        forced command for the deploy SSH key (root-owned, 0755)
/opt/flight-tracker/app/current.jar      symlink -> releases/<sha>.jar
/opt/flight-tracker/app/previous.jar     symlink -> releases/<sha>.jar (rollback target)
/opt/flight-tracker/app/releases/        up to 5 kept jars, oldest pruned after each successful deploy
/etc/flight-tracker/env                  OPENSKY_CLIENT_ID/SECRET, optional sign-in settings, the HMAC peppers (root:flighttracker, 0640)
/etc/systemd/system/flight-tracker.service
/var/lib/flight-tracker/                 StateDirectory: flighttracker.db (+ -wal/-shm)
/usr/local/sbin/cloudflared-patch.sh     patch rule: upgrade cloudflared only once its release is 24 h old
/var/lib/flight-tracker-cloudflared/     StateDirectory: cloudflared-candidate (version + when it was first seen)
```

All commands below assume you're SSHed in as `petter` (full sudo). The
`deploy` user has no interactive shell — its key can only ever run
`deploy.sh`, which is also how you can drive it yourself without going
through CI, by setting `SSH_ORIGINAL_COMMAND` the same way sshd would:

```bash
sudo SSH_ORIGINAL_COMMAND=status   /opt/flight-tracker/bin/deploy.sh
sudo SSH_ORIGINAL_COMMAND=rollback /opt/flight-tracker/bin/deploy.sh
```

## Turning on social login (one time)

Optional sign-in is off until you do this. Favorites and watched flights work
without it: they are then kept in each visitor's browser only. Design:
section9-hq #84; the user side is "Optional sign-in" in the main README. Do it after the domain move,
so the callback URLs are final. `<host>` is the production domain.

1. Google: Cloud Console -> Google Auth Platform. Audience: External, then
   Publish app. Clients -> Create client -> Web application, authorized redirect
   URI `https://<host>/login/oauth2/code/google`. The app asks for `openid` only.
2. GitHub: Settings -> Developer settings -> OAuth Apps -> New OAuth App.
   Authorization callback URL: `https://<host>/login/oauth2/code/github`.
3. Add to `/etc/flight-tracker/env` (see `env.example` for the comments):
   `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `GITHUB_CLIENT_ID`,
   `GITHUB_CLIENT_SECRET`, `FLIGHTTRACKER_PUBLIC_BASE_URL=https://<host>`, and two
   different values, each from its own `openssl rand -base64 32`, as
   `FLIGHTTRACKER_SUBJECT_PEPPER` and `FLIGHTTRACKER_RATE_LIMIT_PEPPER` (leave one
   that is already set). A provider with no id and secret simply stays off. Keep
   the subject pepper: changing it makes every existing profile unreachable.
   Never commit any of these.
4. Decide D3 (whether a further security review is needed; section9-hq #261).
5. Set `FLIGHTTRACKER_PROFILE_ENABLED=true` in the same file. The app refuses
   to start with the flag on and either pepper missing, or with a provider set up and no
   https `FLIGHTTRACKER_PUBLIC_BASE_URL`, or with anything but `true`, `false` or
   nothing as the flag.
6. `sudo systemctl restart flight-tracker`, then check
   `curl -fsS https://<host>/api/health` reports the expected `version` and
   `curl -fsS https://<host>/api/auth/providers` lists the providers you set up.
   A restart keeps everyone signed in; only a login under way has to be
   started again.
7. Test sign-in in the browser and in the iOS home-screen app (section9-hq #485).
8. Rollback: set the flag to `false` (or remove it) and restart. Stored
   profiles stay in the database, unread until it is on again. Favorites and
   watched flights go on working in the browser: someone signed in keeps the
   lists they had there and their changes wait, someone signed out has what
   that browser holds but no account does ("Favorites and watched flights" in
   the main README).

## Logs

```bash
journalctl -u flight-tracker -f              # follow
journalctl -u flight-tracker -n 200 --no-pager
journalctl -u flight-tracker --since "1 hour ago"
```

## Restart

```bash
sudo systemctl restart flight-tracker
systemctl status flight-tracker --no-pager
```

This is exactly what `deploy.sh` itself does on a deploy — restarting by
hand doesn't change `current.jar`, it just re-launches whatever it already
points at.

## Rollback

Points `current.jar` back at `previous.jar`, restarts, and health-checks the
result (fails loudly — exit 3 — if that release is unhealthy too):

```bash
sudo SSH_ORIGINAL_COMMAND=rollback /opt/flight-tracker/bin/deploy.sh
```

This is the same `rollback` verb CI's `deploy` job would run over SSH
(`ssh flight rollback`); running it locally skips the Cloudflare Access hop
but does the exact same thing. There's only one rollback slot — `previous.jar`
— so rolling back twice in a row just flips back to what you started with.

## Status

```bash
sudo SSH_ORIGINAL_COMMAND=status /opt/flight-tracker/bin/deploy.sh
```

Prints `current`/`previous` release SHAs, the live `/api/health` response,
and (via the `deploy` user's scoped sudo) `systemctl status flight-tracker`.
Equivalent to running `curl -s 127.0.0.1:8080/api/health | jq` yourself —
the app never listens on anything but loopback, so this has to run on the
box, not from your laptop.

## SQLite shell

The app holds the DB open in WAL mode the whole time it's running; open it
`-readonly` unless you specifically mean to write:

```bash
sudo sqlite3 -readonly /var/lib/flight-tracker/flighttracker.db
sqlite> .tables
sqlite> select count(*) from flight_position;
sqlite> select count(*) from aircraft;
```

(`sudo` because the file is `flighttracker:flighttracker`-owned, mode 0750
via `StateDirectory=flight-tracker`; root can always read it.)

## Disk usage

```bash
df -h /                                          # overall
sudo du -sh /var/lib/flight-tracker              # DB + WAL/SHM
sudo du -sh /opt/flight-tracker/app/releases      # kept jars (≤5, ~50 MB each)
sudo du -ah /var/lib/flight-tracker | sort -rh | head   # biggest files in the DB dir
```

If the DB directory is growing faster than expected, retention
(`flighttracker.retention.hours`) and the nightly `PRAGMA optimize` /
post-retention `PRAGMA incremental_vacuum` are the first things to check —
see `PositionRetentionService`. `flighttracker.db-wal` staying large between
checkpoints usually just means the app is busy; `PRAGMA wal_checkpoint(TRUNCATE)`
runs automatically after every retention pass.

## Firewall / access

The box has no public inbound port: `ufw` denies everything except what
`cloudflared` tunnels in, and the app binds `127.0.0.1:8080` only (see
`flight-tracker.service`). All SSH — CI's deploy key and your own — goes
through `cloudflared access ssh` against Cloudflare Access; there is nothing
listening on a public port 22 once bootstrap is done (see the comment next
to the `ufw allow 22/tcp` rule in `cloud-init.yaml`).

### Adding a second trusted proxy

The app believes client-IP headers only from a trusted socket peer
(`FLIGHTTRACKER_TRUSTED_PROXIES`, comma-separated IPs or CIDRs, default
`127.0.0.1,::1`: the cloudflared tunnel). Per-IP limits (`/ws/live` cap,
restart rate limit) use the resulting identity.

- **Configure:** add the proxy's address (or CIDR) to the list in the
  service environment, keeping loopback if cloudflared stays, then restart.
  Do not trust a range that holds anything but proxies you run: a trusted
  peer can name any visitor.
- **Headers it must send:** the visitor's IP in `CF-Connecting-IP`, else
  `X-Real-IP`, else `X-Forwarded-For` (read right to left, so the proxy must
  append the address it saw). Values that are not IP literals are ignored.
- **If it sends none:** every visitor behind it shares the proxy's own
  identity, so they share one cap of `FLIGHTTRACKER_WS_MAX_CONNECTIONS_PER_IP`
  (default 8) and the extra tabs get a 1013 close. The app logs
  `Trusted proxy <ip> sent no usable client-IP header` once per proxy IP;
  treat that line as a misconfiguration and fix the proxy, not the cap.
- **Anyone else:** a peer that is not listed is never believed, whatever
  headers it sends.

## Updates

What keeps the live box patched, and what doesn't:

| What | How it's updated |
|---|---|
| Ubuntu packages, including the Java runtime | `unattended-upgrades`, nightly, from Ubuntu's security archives. |
| **cloudflared** | `flight-tracker-cloudflared-patch.timer` runs `/usr/local/sbin/cloudflared-patch.sh` hourly, and it installs a Cloudflare release only once that release is 24 h old, so a bad release is caught before it reaches the box. `unattended-upgrades` is told to leave `cloudflared` alone (`/etc/apt/apt.conf.d/52unattended-upgrades-local` blacklists it), so the script is the only thing that upgrades the tunnel. A server built from `cloud-init.yaml` has all of it; the original VM needs the one-time step below. |
| Restarts after an upgrade | `/usr/local/sbin/restart-if-upgraded` (an apt hook) restarts `cloudflared` or `flight-tracker` only when its binary changed after it started — this is what bounces the tunnel after `cloudflared-patch.sh` installs a release. Kernel and libc updates reboot at 04:30. |
| The app's own dependencies (Maven, npm, GitHub Actions) | Dependabot opens grouped PRs (`.github/dependabot.yml`). CI tests them; merging deploys. |

### One-time: hold cloudflared to the 24 h patch rule (existing VM)

`cloud-init.yaml` only runs when a server is created, so the VM that already
exists needs these once. From a checkout of this repo, in `deploy/hetzner/`,
copy the four files this change adds to the box — `cloudflared-patch.sh`,
`cloudflared-patch.service`, `cloudflared-patch.timer` and
`unattended-upgrades-local.conf` — along with the `restart-if-upgraded` the
block refreshes, then as `petter` on the box:

```bash
# 1. Install the patch script and its systemd units (deploy/hetzner/).
sudo install -m 0755 cloudflared-patch.sh /usr/local/sbin/cloudflared-patch.sh
sudo install -m 0644 cloudflared-patch.service /etc/systemd/system/flight-tracker-cloudflared-patch.service
sudo install -m 0644 cloudflared-patch.timer   /etc/systemd/system/flight-tracker-cloudflared-patch.timer

# 2. Take cloudflared off unattended-upgrades and refresh the restart hook.
sudo install -m 0644 unattended-upgrades-local.conf /etc/apt/apt.conf.d/52unattended-upgrades-local
sudo install -m 0755 restart-if-upgraded /usr/local/sbin/restart-if-upgraded

# 3. Start the timer that enforces the hold.
sudo systemctl daemon-reload
sudo systemctl enable --now flight-tracker-cloudflared-patch.timer

# 4. Check it: installed version, the candidate, and how long it has been held.
sudo /usr/local/sbin/cloudflared-patch.sh --status
```

The first run records whatever apt currently offers and upgrades nothing until
that candidate is 24 h old, so the existing allowlist step (an
`Unattended-Upgrade::Origins-Pattern` for Cloudflare's repo) is gone: with the
origin removed and `cloudflared` blacklisted, the timer is the only thing that
upgrades the tunnel. Nothing is restarted by hand — when the script does install
a release, apt's `DPkg::Post-Invoke` hook (`restart-if-upgraded`) restarts
`cloudflared` because its binary is newer than the running process.

For a major CVE (CVSS 7+ or CISA KEV), lift the hold with
`sudo /usr/local/sbin/cloudflared-patch.sh --now`, inside the 72 h bound.

To copy the files over, run `scp` from a checkout, or paste their contents into `sudo tee`.

### One-time: set the HMAC peppers

`cloud-init.yaml` only runs when a server is created, so the VM that already
exists needs its two pepper variables added by hand. Both are secrets this
deployment alone holds: generate each on the box (never on a laptop you copy
around, and never into this repo), one per variable — do not reuse one value for
both. `openssl rand -base64 32` is 32 random bytes, comfortably over the
required 32-byte minimum:

```bash
# Append each value to the env file as root, then restart.
sudo sh -c 'printf "FLIGHTTRACKER_RATE_LIMIT_PEPPER=%s\n" "$(openssl rand -base64 32)" >> /etc/flight-tracker/env'
sudo sh -c 'printf "FLIGHTTRACKER_SUBJECT_PEPPER=%s\n"     "$(openssl rand -base64 32)" >> /etc/flight-tracker/env'
sudo systemctl restart flight-tracker
```

`FLIGHTTRACKER_RATE_LIMIT_PEPPER` keys the per-client budget rows
(`HotPollUserBudget`): a run with the `prod` profile refuses to start without
it, and a run without that profile logs one warning and derives a random key for
that process only. With `FLIGHTTRACKER_PROFILE_ENABLED=true` it also keys the
sign-in limits, and the app refuses to start without it whatever the profile.
`FLIGHTTRACKER_SUBJECT_PEPPER` keys the social-login subject
hashes (`SubjectHash`); it is needed only once `flighttracker.profile.enabled`
is switched on, and the app refuses to start with that flag on and no pepper.

Changing either pepper does not corrupt anything, but rows written under the old
one become unreachable: the per-client budgets and social-login identities start
fresh, and the orphaned rows are swept within 24 h. Pick both values before the
feature they key is first used, and keep them stable afterwards.
