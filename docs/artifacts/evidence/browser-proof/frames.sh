#!/usr/bin/env bash
# Runs the page test (../frame-proof/probe.mjs) in one browser without a screen. frames.sh chrome|firefox <binary>
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd); kind=$1; bin=$2; d=$(mktemp -d); base=http://127.0.0.1:47111
node "$here/../frame-proof/probe.mjs" > "$d/probe.log" 2>&1 & probe=$!
trap 'kill $probe ${b:-} 2>/dev/null || true' EXIT
sleep 1
open() { # profile, address. Pop-ups are allowed, as the steps for a person say.
  mkdir -p "$d/$1"
  if [ "$kind" = firefox ]; then
    echo 'user_pref("dom.disable_open_during_load", false);' > "$d/$1/user.js"
    "$bin" --headless --no-remote --profile "$d/$1" "$2" > "$d/$1.log" 2>&1 &
  else "$bin" --headless --no-first-run --disable-popup-blocking --user-data-dir="$d/$1" --remote-debugging-port=0 "$2" > "$d/$1.log" 2>&1 & fi
  b=$!
}
open page "$base/"; sleep 78; kill $b; wait $b 2>/dev/null || true
curl -fsS "$base/download" -o "$d/page.html"; open file "file://$d/page.html"; sleep 12; kill $b; wait $b 2>/dev/null || true
curl -fsS "$base/report" > "$d/report.json"
node -e '
const r=JSON.parse(require("fs").readFileSync(process.argv[1]));console.log("FRAMES",r.browsers.join(" ; "))
for(const [c,v] of Object.entries(r.cases))console.log("FRAME | "+c+" | rules: "+v.guarded+" | with Connection-Allowlist: "+v["guarded-allowlist"]+" | downloaded file: "+r.file[c])' "$d/report.json"
