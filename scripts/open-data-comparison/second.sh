#!/bin/bash
# Second route sample: 320 callsigns that weren't in the first one. Usage: second.sh <data-dir> <new-dir>
set -eu; cd "$(dirname "$0")"; mkdir -p "$2"; cp -n "$1/routes.csv" "$1/airports.csv" "$2/"
SITE=$(ls "$1"/*-site.json | tail -1); echo "site $SITE"
case "$SITE" in *20261229T17*) echo "stop: still the first snapshot"; exit 1;; esac
python3 -I routes.py "$2" "$SITE" 320 "$1/adsbdb.json"; python3 -I routefit.py "$2" "$SITE"
