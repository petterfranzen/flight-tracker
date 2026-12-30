import glob,json,sqlite3,sys
seen={}
for f in glob.glob(sys.argv[2]+"/*Z-*-[0-9].json"):
    for a in json.load(open(f)).get("ac") or []: seen[a["hex"].lower()]=(a.get("r"),a.get("t"))
r={i.lower():(x,t) for i,x,t in sqlite3.connect(sys.argv[1]).execute("select a.Icao,a.Registration,m.Icao from Aircraft a join ModelType m using(ModelTypeId)")}
b=[i for i in seen if i in r and all(seen[i])]
print("both name",len(b),"same reg",sum(seen[i][0].replace("-","")==r[i][0].replace("-","") for i in b),"same type",sum(seen[i][1]==r[i][1] for i in b))
