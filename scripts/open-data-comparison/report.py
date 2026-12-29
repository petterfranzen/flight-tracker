"""Turns summary.jsonl into the report's tables. Usage: report.py <data-dir>"""
import json, pathlib, statistics as st, sys
R = [json.loads(l) for l in open(pathlib.Path(sys.argv[1]) / "summary.jsonl")]
p = lambda a, b: f"{100*a/b:.0f}%" if b else "–"
def row(name, xs):
    t = lambda k: sum(x[k] for x in xs)
    site, lol, kept, lolin = t("site"), t("lol"), t("site_also_in_lol"), t("lol_also_in_site")
    return f"| {name} | {site} | {lol} | {p(kept, site)} | {p(site-kept, site)} | +{p(lol-lolin, site)} |"
print(f"{len(R)} snapshot(s): " + ", ".join(r["at"] for r in R) + "\n")
print("| Area | Site now | adsb.lol | Kept | Lost | New |\n|---|---|---|---|---|---|")
for g in R[0]["regions"]: print(row(g, [r["regions"][g] for r in R]))
print(row("**All eight**", [v for r in R for v in r["regions"].values()]))
print("\nPer snapshot, all eight:")
for r in R: print(row(r["at"], list(r["regions"].values())))
A = [v for r in R for v in r["regions"].values()]
med = lambda k, i: st.median(v[k][i] for v in A if v[k][i] is not None)
print(f"\nPosition age s, median region (p50/p90): site {med('site_age_s_p50_p90',0)}/{med('site_age_s_p50_p90',1)}, adsb.lol {med('lol_age_s_p50_p90',0)}/{med('lol_age_s_p50_p90',1)}")
for k, d in (("site_no_callsign", "site"), ("lol_no_callsign", "lol"), ("lol_mlat", "lol"), ("lol_no_type_or_reg", "lol")): print(k, p(sum(v[k] for v in A), sum(v[d] for v in A)))
for a in R[0]["airports"]: print(a, "on the ground:", "; ".join(json.dumps(r["airports"][a]) for r in R))
