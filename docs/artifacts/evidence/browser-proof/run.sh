#!/usr/bin/env bash
# Browser proof in a throw-away DSH. run.sh <dsh version folder> <work folder> <browser binary>
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd); version=$1; work=$2; browser=$3
[ ! -e "$work" ] || { echo "work folder exists" >&2; exit 2; }
mkdir -p "$work/dsh-home/profiles/web/node_modules/probe-browser"; work=$(cd "$work" && pwd)
modules="$here/$version/node_modules"; profile="$work/dsh-home/profiles/web"
ln -s "$modules/@deepseek-ai" "$profile/node_modules/@deepseek-ai"
cp "$here"/plugin/{index.js,package.json} "$profile/node_modules/probe-browser/"
sed "s#__PROOF__#$work#" "$here/launcher.sh" > "$work/launcher.sh"; chmod 700 "$work/launcher.sh"
sed "s#__PROOF__#$work#" "$here/plugin/cordis.patch.yml" > "$profile/node_modules/probe-browser/cordis.patch.yml"
echo '[]' > "$profile/cordis.patch.yml"
echo '{"name":"dsh-profile-web","private":true,"dependencies":{"probe-browser":"0.0.1"},"dsh":{"profile":{"bundles":["@deepseek-ai/dsh-base","@deepseek-ai/dsh-web-app","probe-browser"]}}}' > "$profile/package.json"
echo "$browser" > "$work/browser"; echo control > "$work/mode"
if [ -n "${PROOF_SUDO:-}" ]; then
  sudo -n tcpdump -lnn -i any 'udp port 53 or udp port 5353 or net 192.0.2.0/24' > "$work/packets.txt" 2> "$work/tcpdump.err" &
  sleep 1
fi
DSH_HOME="$work/dsh-home" PROOF="$work" timeout 480 "$here/$version/node_modules/.bin/dsh" --profile web --no-open --port "${PROOF_PORT:-39117}" > "$work/dsh.log" 2>&1 &
dsh=$!
for _ in $(seq 1 470); do [ -e "$work/done" ] && break; kill -0 $dsh 2>/dev/null || break; sleep 1; done
kill $dsh 2>/dev/null || true; wait $dsh 2>/dev/null || true
if [ -n "${PROOF_SUDO:-}" ]; then sleep 1; sudo -n pkill tcpdump || true; fi
[ -e "$work/result.json" ] || { echo "no result; log without addresses that carry a login:"; grep -v token= "$work/dsh.log" | head -40; exit 1; }
node "$here/summary.mjs" "$work/result.json" "$work/packets.txt"
