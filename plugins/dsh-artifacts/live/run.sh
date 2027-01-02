#!/usr/bin/env bash
# Live suite of the browser part. run.sh <dsh version folder> <work folder> [--dry]   (see README.md)
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
[ $# -ge 2 ] || { echo "usage: run.sh <dsh version folder> <work folder> [--dry]" >&2; exit 2; }
version=$(cd "$1" && pwd); work=$2; dry=${3:-}
[ -x "$version/node_modules/.bin/dsh" ] || { echo "no DSH in $version" >&2; exit 2; }
[ ! -e "$work" ] || { echo "the work folder exists" >&2; exit 2; }
[ -z "$dry" ] || [ "$dry" = --dry ] || { echo "unknown option $dry" >&2; exit 2; }
[ "$(id -u)" != 0 ] || { echo "not as root: a browser has no sandbox there" >&2; exit 2; }
mkdir -p "$work"; work=$(cd "$work" && pwd)
finish() { if [ -n "${LIVE_SUDO:-}" ]; then sudo -n pkill -x tcpdump || true; fi; }
trap finish EXIT
if [ -n "${LIVE_SUDO:-}" ]; then
  echo "127.0.0.1 private.live-proof.test" | sudo -n tee -a /etc/hosts > /dev/null
  sudo -n tcpdump -lnn -i any 'udp port 53 or udp port 5353 or net 192.0.2.0/24' > "$work/packets.txt" 2> "$work/tcpdump.err" &
  sleep 1
fi
code=0
timeout -k 10 540 node "$here/run.mjs" "$version" "$work" $dry || code=$?
[ "$code" -lt 124 ] || echo "CASE | run | the suite ends in time | FAIL | stopped after 9 minutes"
exit "$code"
