#!/usr/bin/env bash
# Runs the page test (../frame-proof/probe.mjs) in one browser without a screen. frames.sh chrome|firefox <binary>
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd); kind=$1; bin=$2; d=$(mktemp -d); ip=$(hostname -I | awk '{print $1}'); base=http://$ip:47111
# WebRTC does not use loopback, so the test runs on the address of the machine, as it does for a phone.
# dns-prefetch: each mode asks for a name of its own, and the packet log shows which names were asked for.
# WebRTC gets four seconds instead of one: with one second its unprotected copy did not arrive either.
sed "s#//\${t.run}.frame-proof#//\${t.key.replace('/','-')}-\${t.run}.frame-proof#" "$here/../frame-proof/probe.mjs" | sed "s#setTimeout(r,1000)#setTimeout(r,/webrtc/.test(c)?4000:1000)#" > "$d/probe.mjs"; grep -q "test(c)?4000" "$d/probe.mjs"; grep -q 't.key.replace' "$d/probe.mjs"
sudo -n tcpdump -lnn -i any 'udp port 53' > "$d/packets.txt" 2> /dev/null &
node "$d/probe.mjs" --host "$ip" > "$d/probe.log" 2>&1 & probe=$!
trap 'kill $probe ${b:-} 2>/dev/null || true; sudo -n pkill tcpdump || true' EXIT
sleep 1
open() { # profile, address. Pop-ups are allowed, as the steps for a person say.
  mkdir -p "$d/$1"
  if [ "$kind" = firefox ]; then
    echo 'user_pref("dom.disable_open_during_load", false);' > "$d/$1/user.js"
    "$bin" --headless --no-remote --profile "$d/$1" "$2" > "$d/$1.log" 2>&1 &
  else "$bin" --headless --no-first-run --disable-popup-blocking --user-data-dir="$d/$1" --remote-debugging-port=0 "$2" > "$d/$1.log" 2>&1 & fi
  b=$!
}
open page "$base/"
for _ in $(seq 1 130); do sleep 1; [ "$(curl -fsS "$base/report" | grep -c "not run")" = 0 ] && break; done; sleep 6
kill $b; wait $b 2>/dev/null || true
curl -fsS "$base/download" -o "$d/page.html"; open file "file://$d/page.html"; sleep 12; kill $b; wait $b 2>/dev/null || true
curl -fsS "$base/report" > "$d/report.json"
node -e '
const r=JSON.parse(require("fs").readFileSync(process.argv[1]));console.log("FRAMES",r.browsers.join(" ; "))
for(const [c,v] of Object.entries(r.cases))console.log("FRAME | "+c+" | rules: "+v.guarded+" | with Connection-Allowlist: "+v["guarded-allowlist"]+" | downloaded file: "+r.file[c])' "$d/report.json"
for m in control guarded guarded-allowlist file; do echo "FRAME-DNS | $m | $(grep -q "$m-dns-prefetch-[0-9a-f]*\.frame-proof" "$d/packets.txt" && echo 'name was asked for' || echo 'name not seen')"; done
