"""Fair version of the position check, offline: same callsigns, single-leg VRS routes apart, and a random baseline.
Usage: routefit.py <data-dir> <site.json>"""
import csv, json, math, pathlib, random, sys
D = pathlib.Path(sys.argv[1]); rd = lambda f: csv.DictReader(open(D / f, encoding="utf-8-sig"))
vrs = {r["Callsign"]: r["AirportCodes"].split("-") for r in rd("routes.csv")}
ap = {r["ICAO"] or r["Code"]: (float(r["Latitude"]), float(r["Longitude"])) for r in rd("airports.csv") if r["Latitude"]}
got = json.load(open(D / "adsbdb.json")); pos = {(a["callsign"] or "").strip(): (a["latitude"], a["longitude"], a["headingDeg"]) for a in json.load(open(sys.argv[2])) if not a["onGround"]}
def km(p, q):
    a, b, c, d = map(math.radians, (p[0], p[1], q[0], q[1]))
    return 12742 * math.asin(math.sqrt(math.sin((c-a)/2)**2 + math.cos(a)*math.cos(c)*math.sin((d-b)/2)**2))
def fit(legs, p): return any(km(o, p) + km(p, d) <= 1.2 * km(o, d) + 100 for o, d in legs)
L = lambda v: [(ap[x], ap[y]) for x, y in zip(v, v[1:])]
both = [c for c in got if got[c] and c in vrs and c in pos and all(x in ap for x in vrs[c])]
one = [c for c in both if len(vrs[c]) == 2]
A = lambda c: [(got[c][3], got[c][4])]
for name, s in (("known to both", both), ("single-leg in VRS", one), ("single-leg, sources differ", [c for c in one if vrs[c] != [got[c][0], got[c][2]]])):
    random.seed(1); mix = s[:]; random.shuffle(mix)
    print(f"{name}: {len(s)} callsigns | position fits VRS {sum(fit(L(vrs[c]), pos[c]) for c in s)} | adsbdb {sum(fit(A(c), pos[c]) for c in s)} | shuffled VRS {sum(fit(L(vrs[m]), pos[c]) for c, m in zip(s, mix))}")
