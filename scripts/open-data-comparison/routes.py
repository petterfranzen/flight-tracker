"""Which source knows the route of live airline callsigns? Usage: routes.py <data-dir> <site.json> <sample size> [earlier adsbdb.json to leave out]
VRS standing data (routes.csv, airports.csv; CC0) against adsbdb, asked for a random sample, slowly."""
import csv, json, math, pathlib, random, re, subprocess, sys, time
D = pathlib.Path(sys.argv[1]); UA = "Mozilla/5.0 (compatible; data-comparison)"
def curl(url, path):
    r = subprocess.run(["curl", "-sS", "-m", "60", "--compressed", "-A", UA, "-o", str(path), "-w", "%{http_code}", url], capture_output=True, text=True)
    return r.stdout.strip()
for f in ("routes.csv", "airports.csv"):
    if not (D / f).exists():
        c = curl("https://vrs-standing-data.adsb.lol/" + f, D / f)
        if c != "200": (D / f).unlink(missing_ok=True); sys.exit(f"stop: HTTP {c} for {f}")
rd = lambda f: csv.DictReader(open(D / f, encoding="utf-8-sig"))
vrs = {r["Callsign"]: r["AirportCodes"].split("-") for r in rd("routes.csv")}
ap = {r["ICAO"] or r["Code"]: (float(r["Latitude"]), float(r["Longitude"])) for r in rd("airports.csv") if r["Latitude"]}
print("vrs routes", len(vrs), "airports", len(ap), "| more than one leg", sum(len(v) > 2 for v in vrs.values()))
site = [a for a in json.load(open(sys.argv[2])) if a["state"] == "LIVE" or not a["onGround"]]
latest = max(a["observedAt"] for a in site)
site = [a for a in site if a["callsign"] and a["observedAt"] >= time.strftime("%Y-%m-%dT%H:%M:%S", time.gmtime(time.mktime(time.strptime(latest[:19], "%Y-%m-%dT%H:%M:%S")) - 600))]
line = {a["callsign"].strip(): a for a in site if re.fullmatch(r"[A-Z]{3}\d[0-9A-Z]{0,4}", a["callsign"].strip())}
print("fresh airborne with callsign", len(site), "| airline-style", len(line), "| of those in VRS", sum(c in vrs for c in line))
if len(sys.argv) > 4: line = {c: a for c, a in line.items() if c not in json.load(open(sys.argv[4]))}
random.seed(536); sample = random.sample(sorted(line), min(int(sys.argv[3]), len(line)))
cache = D / "adsbdb.json"; got = json.loads(cache.read_text()) if cache.exists() else {}
for c in sample:
    if c in got: continue
    code = curl("https://api.adsbdb.com/v0/callsign/" + c, D / "one.json")
    if code == "429": print("stop: adsbdb 429 after", len(got)); break
    if code == "200":
        r = json.loads((D / "one.json").read_text())["response"]["flightroute"]
        got[c] = [r["origin"]["icao_code"], (r.get("midpoint") or {}).get("icao_code"), r["destination"]["icao_code"],
                  [r["origin"]["latitude"], r["origin"]["longitude"]], [r["destination"]["latitude"], r["destination"]["longitude"]]]
    elif code == "404": got[c] = None
    else: print("skip", c, code)
    cache.write_text(json.dumps(got)); time.sleep(1.5)
def km(p, q):
    a, b, c, d = map(math.radians, (*p, *q))
    return 12742 * math.asin(math.sqrt(math.sin((c-a)/2)**2 + math.cos(a)*math.cos(c)*math.sin((d-b)/2)**2))
def fits(legs, p):   # is the plane roughly on some leg? (detour under 20 % + 100 km)
    return any(km(o, p) + km(p, d) <= 1.2 * km(o, d) + 100 for o, d in legs)
n = dict(sample=0, both=0, only_vrs=0, only_adsbdb=0, neither=0, same=0, adsbdb_is_one_leg_of_vrs=0, reversed=0, differ=0,
         vrs_fits=0, vrs_checked=0, adsbdb_fits=0, adsbdb_checked=0, differ_only_vrs_fits=0, differ_only_adsbdb_fits=0)
for c in sample:
    if c not in got: continue
    n["sample"] += 1; v, a = vrs.get(c), got[c]; p = (line[c]["latitude"], line[c]["longitude"]); vf = af = None
    if v and all(x in ap for x in v): vf = fits([(ap[x], ap[y]) for x, y in zip(v, v[1:])], p); n["vrs_checked"] += 1; n["vrs_fits"] += vf
    if a: af = fits([(a[3], a[4])], p); n["adsbdb_checked"] += 1; n["adsbdb_fits"] += af
    n["both" if v and a else "only_vrs" if v else "only_adsbdb" if a else "neither"] += 1
    if v and a:
        s = [x for x in a[:3] if x]
        if v == s: n["same"] += 1
        elif (a[0], a[2]) in zip(v, v[1:]): n["adsbdb_is_one_leg_of_vrs"] += 1
        elif v == s[::-1]: n["reversed"] += 1
        else: n["differ"] += 1
        if v != s: n["differ_only_vrs_fits"] += bool(vf and not af); n["differ_only_adsbdb_fits"] += bool(af and not vf)
print(json.dumps(n))
