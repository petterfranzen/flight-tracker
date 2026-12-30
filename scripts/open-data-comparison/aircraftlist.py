"""How many of our live planes the VRS standing data (CC0) knows: python3 -I aircraftlist.py <file.sqb> <site snapshot.json> [seed]"""
import json, random, sqlite3, sys
db = sqlite3.connect(f"file:{sys.argv[1]}?mode=ro", uri=True)
snap = json.load(open(sys.argv[2]))
planes = snap if isinstance(snap, list) else next(v for v in snap.values() if isinstance(v, list))
live = sorted({p["icao24"].lower() for p in planes})
rows = {i.lower(): (reg, t, y) for i, reg, t, y in db.execute(
    "select a.Icao, a.Registration, m.Icao, a.YearBuilt from Aircraft a left join ModelType m using (ModelTypeId)")}
print("list:", len(rows), "aircraft, created", db.execute("select CreatedUtc from DatabaseVersion").fetchone()[0])
def share(name, ids):
    known = [rows[i] for i in ids if i in rows]
    both = sum(1 for r, t, _ in known if r and t and not t.startswith("-"))
    print(f"{name}: {len(ids)} live, {len(known)} in the list, {both} with type and registration ({100*both/max(1,len(ids)):.0f}%)")
random.seed(int(sys.argv[3]) if len(sys.argv) > 3 else 1)
share("sample", random.sample(live, 200)); share("all", live)
share("US addresses", [i for i in live if i[0] == "a"]); share("others", [i for i in live if i[0] != "a"])
for t in ("A388", "B744", "B748", "B738", "E190"):
    print(t, "in list", sum(r[1] == t for r in rows.values()), "live", sum(1 for i in live if i in rows and rows[i][1] == t))
