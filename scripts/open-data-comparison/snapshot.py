"""One moment of adsb.lol against what the live site shows. Usage: snapshot.py <data-dir>
Reads the site's public /api/flights/live once and adsb.lol's /v2/point once per circle.
Prints and appends aggregates only (summary.jsonl); raw answers stay in the data dir."""
import json, math, subprocess, sys, time, datetime as dt, pathlib
OUT = pathlib.Path(sys.argv[1]); OUT.mkdir(parents=True, exist_ok=True)
UA = "Mozilla/5.0 (compatible; data-comparison)"
SITE = "https://flight.marblehouse.tech/api/flights/live"
LOL = "https://api.adsb.lol/v2/point/%s/%s/250"
FLOOR = 100          # leave this much of the shared daily allowance
INNER_KM = 370       # compared area; the 463 km circle leaves room for planes that moved
REGIONS = {
 "Sweden": [(59.5, 16), (65.5, 19)],
 "UK": [(52.5, -1.5), (57, -4)],
 "Central Europe": [(49.5, 10.5), (49, 18)],
 "US east coast": [(40.5, -74.5), (33.5, -81)],
 "India": [(28.5, 77), (19, 74), (13, 79)],
 "Brazil": [(-23, -46.5), (-15.8, -47.9)],
 "Australia": [(-34, 150), (-37.8, 144.5)],
 "North Atlantic": [(51, -30), (53, -40), (47, -38)],
}
AIRPORTS = {"Arlanda": (59.6519, 17.9186), "Heathrow": (51.4706, -0.4619)}

def get(url, name):
    p, h = OUT / name, OUT / "headers.txt"
    r = subprocess.run(["curl", "-sS", "-m", "60", "--compressed", "-A", UA, "-D", str(h), "-o", str(p),
                        "-w", "%{http_code} %{size_download}", url], capture_output=True, text=True)
    code, size = (r.stdout.split() + ["0", "0"])[:2]
    left = [l.split(":")[1].strip() for l in h.read_text().splitlines() if l.lower().startswith("x-ratelimit-remaining")]
    if code != "200": sys.exit(f"stop: HTTP {code} from {url} {r.stderr.strip()}")
    return json.loads(p.read_text()), int(size), int(left[-1]) if left else None

def km(a, b, c, d):
    a, b, c, d = map(math.radians, (a, b, c, d))
    return 12742 * math.asin(math.sqrt(math.sin((c-a)/2)**2 + math.cos(a)*math.cos(c)*math.sin((d-b)/2)**2))
def pct(xs, q):
    xs = sorted(xs); return round(xs[min(len(xs)-1, int(len(xs)*q))], 1) if xs else None

now = time.time(); stamp = dt.datetime.fromtimestamp(now, dt.timezone.utc).strftime("%Y%m%dT%H%MZ")
site, size, _ = get(SITE, f"{stamp}-site.json")
for a in site:
    a["age"] = now - dt.datetime.fromisoformat(a["observedAt"].replace("Z", "+00:00")).timestamp()
allsite = {a["icao24"]: a for a in site}
result = {"at": stamp, "site_total": len(site), "site_bytes": size,
          "site_air_10min": sum(1 for a in site if not a["onGround"] and a["age"] <= 600), "regions": {}, "airports": {}}
if result["site_air_10min"] < 3000: sys.exit("stop: the site has too few fresh planes (just deployed?), try again in 15 minutes")
lol_ground, lolbytes = {}, 0
for region, circles in REGIONS.items():
    lol, near = {}, lambda a, b: any(km(a, b, *c) <= INNER_KM for c in circles)
    for i, c in enumerate(circles):
        d, size, left = get(LOL % c, f"{stamp}-{region.replace(' ', '_')}-{i}.json")
        lolbytes += size
        for a in d["ac"]:
            if "lat" in a and not a["hex"].startswith("~"): lol[a["hex"]] = a
        if left is not None and left < FLOOR: sys.exit(f"stop: only {left} calls left today")
        time.sleep(2.5)
    lol_ground.update({h: a for h, a in lol.items() if a.get("alt_baro") == "ground"})
    air = {h: a for h, a in lol.items() if a.get("alt_baro") != "ground"}
    lin = {h: a for h, a in air.items() if near(a["lat"], a["lon"])}
    # "fresh": really heard within 10 min (the site's world sweep runs every 6 min)
    fresh = {h: a for h, a in allsite.items() if not a["onGround"] and a["age"] <= 600}
    sin = {h: a for h, a in fresh.items() if near(a["latitude"], a["longitude"])}
    drawn = [a for a in site if not a["onGround"] and near(a["latitude"], a["longitude"])]
    both_s = [h for h in sin if h in air]; both_l = [h for h in lin if h in fresh]
    ages = [a.get("seen_pos", 0) for a in lin.values()]
    result["regions"][region] = {
        "site": len(sin), "site_drawn_incl_estimated": len(drawn), "lol": len(lin),
        "site_also_in_lol": len(both_s), "lol_also_in_site": len(both_l),
        "either": len(set(sin) | set(lin)),
        "site_age_s_p50_p90": [pct([a["age"] for a in sin.values()], q) for q in (.5, .9)],
        "lol_age_s_p50_p90": [pct(ages, q) for q in (.5, .9)],
        "site_no_callsign": sum(1 for a in sin.values() if not (a["callsign"] or "").strip()),
        "lol_no_callsign": sum(1 for a in lin.values() if not a.get("flight", "").strip()),
        "lol_mlat": sum(1 for a in lin.values() if a.get("type") == "mlat"),
        "lol_no_type_or_reg": sum(1 for a in lin.values() if not (a.get("t") and a.get("r")))}
for name, c in AIRPORTS.items():
    s = {a["icao24"]: a for a in site if a["onGround"] and km(a["latitude"], a["longitude"], *c) <= 5}
    l = {h for h, a in lol_ground.items() if km(a["lat"], a["lon"], *c) <= 5}
    s10 = {h for h, a in s.items() if a["age"] <= 600}
    result["airports"][name] = {"site_shown": len(s), "site_heard_10min": len(s10), "lol": len(l),
                                "lol_also_shown": len(l & set(s)), "both_10min": len(l & s10)}
result["lol_bytes"], result["lol_left"] = lolbytes, left
with open(OUT / "summary.jsonl", "a") as f: f.write(json.dumps(result) + "\n")
print(json.dumps({k: v for k, v in result.items() if k not in ("regions", "airports")}))
for k, v in {**result["regions"], **result["airports"]}.items(): print(k, json.dumps(v))
