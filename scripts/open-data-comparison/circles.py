"""How many 250 nm circles cover the aircraft the site shows? Greedy; offline. Usage: circles.py <site.json>"""
import json, math, sys, datetime as dt
s = json.load(open(sys.argv[1])); t = lambda a: dt.datetime.fromisoformat(a["observedAt"].replace("Z", "+00:00")).timestamp()
m = max(map(t, s)); P = [(a["latitude"], a["longitude"]) for a in s if not a["onGround"] and m - t(a) <= 600]
v = lambda p: (math.cos(math.radians(p[0]))*math.cos(math.radians(p[1])), math.cos(math.radians(p[0]))*math.sin(math.radians(p[1])), math.sin(math.radians(p[0])))
V = [v(p) for p in P]; C = [v((la, lo)) for la in range(-60, 82, 2) for lo in [x*2/max(.15, math.cos(math.radians(la))) - 180 for x in range(int(180*max(.15, math.cos(math.radians(la)))))]]
lim = math.cos(463/6371); cov = [{i for i, q in enumerate(V) if c[0]*q[0]+c[1]*q[1]+c[2]*q[2] >= lim} for c in C]
left = set(range(len(V))); n = 0; marks = [.5, .8, .9, .95, .99]
while left and n < 1000:
    b = max(cov, key=lambda x: len(x & left)); g = b & left
    if not g: break
    left -= g; n += 1
    while marks and 1 - len(left)/len(V) >= marks[0]: print(f"{marks.pop(0):.0%} of {len(V)} aircraft: {n} circles")
    if n == 25 or n == 50: print(n, "circles cover", f"{1-len(left)/len(V):.0%}")
    if not marks: break
