"""One region from a round that stopped early. Usage: partial.py <data-dir> <stamp> <region> <n-circles>"""
import ast, json, math, pathlib, sys, datetime as dt
src = open(pathlib.Path(__file__).with_name("snapshot.py")).read()
keep = [n for n in ast.parse(src).body if isinstance(n, ast.FunctionDef) and n.name in ("km", "pct")
        or isinstance(n, ast.Assign) and getattr(n.targets[0], "id", "") in ("REGIONS", "AIRPORTS", "INNER_KM")]
exec(compile(ast.Module(keep, []), "snapshot", "exec"))
D, stamp, region, n = pathlib.Path(sys.argv[1]), sys.argv[2], sys.argv[3], int(sys.argv[4])
f0 = D / f"{stamp}-{region.replace(' ', '_')}-0.json"
site = json.loads((D / f"{stamp}-site.json").read_text())
lol, now = {}, None
for i in range(n):
    d = json.loads((D / f"{stamp}-{region.replace(' ', '_')}-{i}.json").read_text())
    now = now or d["now"] / (1000 if d["now"] > 1e11 else 1)
    lol.update({a["hex"]: a for a in d["ac"] if "lat" in a and not a["hex"].startswith("~")})
for a in site: a["age"] = now - dt.datetime.fromisoformat(a["observedAt"].replace("Z", "+00:00")).timestamp()
near = lambda a, b: any(km(a, b, *c) <= INNER_KM for c in REGIONS[region])
air = {h: a for h, a in lol.items() if a.get("alt_baro") != "ground"}
fresh = {a["icao24"]: a for a in site if not a["onGround"] and a["age"] <= 600}
sin = {h: a for h, a in fresh.items() if near(a["latitude"], a["longitude"])}
lin = {h: a for h, a in air.items() if near(a["lat"], a["lon"])}
print(stamp, region, "site", len(sin), "lol", len(lin), "kept", sum(h in air for h in sin), "lol also in site", sum(h in fresh for h in lin))
for q in (.5, .9): print("age p", q, "site", pct([a["age"] for a in sin.values()], q), "lol", pct([a.get("seen_pos", 0) for a in lin.values()], q))
print("no callsign site", sum(not (a["callsign"] or "").strip() for a in sin.values()), "lol", sum(not a.get("flight", "").strip() for a in lin.values()))
for name, c in AIRPORTS.items():
    if any(km(*c, *x) < 400 for x in REGIONS[region]):
        g = [a for a in site if a["onGround"] and km(a["latitude"], a["longitude"], *c) <= 5]
        print(name, "ground: site", len(g), "heard <=10min", sum(a["age"] <= 600 for a in g), "lol", sum(a.get("alt_baro") == "ground" and km(a["lat"], a["lon"], *c) <= 5 for a in lol.values()))
