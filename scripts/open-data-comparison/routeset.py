"""Does adsb.lol's own route set know more than the VRS file? One request, 100 live airline callsigns.
Usage: routeset.py <data-dir> <site.json>"""
import csv, json, pathlib, random, re, subprocess, sys
D = pathlib.Path(sys.argv[1])
vrs = {r["Callsign"]: r["AirportCodes"] for r in csv.DictReader(open(D / "routes.csv", encoding="utf-8-sig"))}
site = [a for a in json.load(open(sys.argv[2])) if a["state"] == "LIVE" and not a["onGround"]]
line = {a["callsign"].strip(): a for a in site if re.fullmatch(r"[A-Z]{3}\d[0-9A-Z]{0,4}", (a["callsign"] or "").strip())}
random.seed(536); pick = random.sample(sorted(line), min(100, len(line)))
body = json.dumps({"planes": [{"callsign": c, "lat": line[c]["latitude"], "lng": line[c]["longitude"]} for c in pick]})
r = subprocess.run(["curl", "-sS", "-m", "60", "--compressed", "-A", "Mozilla/5.0 (compatible; data-comparison)", "-H", "Content-Type: application/json",
                    "--data-binary", "@-", "-o", str(D / "routeset.json"), "-w", "%{http_code}", "https://api.adsb.lol/api/0/routeset"], input=body, capture_output=True, text=True)
if not r.stdout.startswith("2"): sys.exit(f"stop: HTTP {r.stdout} {r.stderr}")
if not (D / "routeset.json").read_text().strip(): sys.exit(f"stop: HTTP {r.stdout} with an empty body")
got = {x["callsign"]: x for x in json.loads((D / "routeset.json").read_text())}
code = lambda c: (got.get(c) or {}).get("airport_codes") or "unknown"
known = [c for c in pick if code(c) != "unknown"]
print(json.dumps({"asked": len(pick), "routeset_knows": len(known), "vrs_knows": sum(c in vrs for c in pick),
                  "routeset_not_vrs": sum(c not in vrs for c in known), "vrs_not_routeset": sum(c in vrs and c not in known for c in pick),
                  "same_when_both": sum(vrs.get(c) == code(c) for c in known), "plausible": sum(bool(got[c].get("plausible")) for c in known)}))
