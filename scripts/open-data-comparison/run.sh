#!/bin/bash
# One open data round: snapshot, route set (first round only), tables. Usage: run.sh <data-dir>
set -eu; cd "$(dirname "$0")"; D=$1
python3 -I snapshot.py "$D"
S=$(ls "$D"/*-site.json | tail -1)
[ -f "$D/routeset.txt" ] || python3 -I routeset.py "$D" "$S" > "$D/routeset.txt" || rm -f "$D/routeset.txt"
cat "$D/routeset.txt" 2>/dev/null || true
python3 -I report.py "$D"
