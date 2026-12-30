"""Share of adsb.lol's planes that come with registration and type, and of our live ones it names: python3 -I loltypes.py <data dir> <round>"""
import glob, json, random, sys
seen = {}
for f in glob.glob(f"{sys.argv[1]}/{sys.argv[2]}-*-[0-9].json"):
    for a in json.load(open(f)).get("ac") or []: seen[a["hex"].lower().lstrip("~")] = (a.get("r"), a.get("t"), a.get("desc"))
n = len(seen)
print("adsb.lol planes:", n, *(f"{k} {sum(1 for v in seen.values() if v[i])*100//n}%" for i, k in enumerate(("registration", "type", "description"))))
snap = json.load(open(f"{sys.argv[1]}/{sys.argv[2]}-site.json"))
planes = snap if isinstance(snap, list) else next(v for v in snap.values() if isinstance(v, list))
both = sorted({p["icao24"].lower() for p in planes} & set(seen))
s = random.Random(1).sample(both, min(200, len(both)))
print("shown by both:", len(both), "| sample", len(s), "with registration and type:", sum(1 for i in s if seen[i][0] and seen[i][1]))
print("types:", len({v[1] for v in seen.values() if v[1]}))
