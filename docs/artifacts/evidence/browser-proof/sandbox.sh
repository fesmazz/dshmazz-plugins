#!/usr/bin/env bash
# Does Chromium's own sandbox run on this system, and what does it need? Changes kernel settings:
# only for a throw-away machine. sandbox.sh <browser binary>...
set -uo pipefail
show() { for k in kernel.apparmor_restrict_unprivileged_userns kernel.unprivileged_userns_clone user.max_user_namespaces; do printf '%s=%s ' "$k" "$(sysctl -n $k 2>/dev/null || echo none)"; done; echo; }
try() { # label, browser, extra flags
  local label=$1 b=$2; shift 2; local d; d=$(mktemp -d)
  "$b" --headless --disable-gpu --no-first-run --user-data-dir="$d" --remote-debugging-port=0 "$@" 'data:text/html,<p>x' > "$d/log" 2>&1 & local pid=$!
  local state='did not start' detail='' p
  for _ in $(seq 1 24); do # started means: a page process exists
    sleep .5; kill -0 $pid 2>/dev/null || break
    p=$(pgrep -f -- '--type=renderer' | head -1); [ -n "$p" ] || continue
    sleep .5; state=started
      detail="seccomp=$(awk '/^Seccomp:/{print $2}' /proc/$p/status) pid-namespaces=$(awk '/^NSpid:/{print NF-1}' /proc/$p/status) no-new-privs=$(awk '/^NoNewPrivs:/{print $2}' /proc/$p/status)"; break
  done
  echo "SANDBOX | $label | $state | $detail | $(grep -iE 'sandbox|namespace' "$d/log" | head -1 | cut -c1-220)"
  kill $pid 2>/dev/null; wait $pid 2>/dev/null; pkill -f -- "--user-data-dir=$d" 2>/dev/null; sleep .5; rm -rf "$d"
}
echo "SYSTEM | $(. /etc/os-release; echo "$PRETTY_NAME") | $(uname -r) | $(show)"
before_a=$(sysctl -n kernel.apparmor_restrict_unprivileged_userns 2>/dev/null); before_n=$(sysctl -n user.max_user_namespaces)
for b in "$@"; do echo "BROWSER | $b | $("$b" --version 2>/dev/null) | helper: $(stat -c '%A %U' "$(dirname "$b")"/chrome[-_]sandbox 2>/dev/null)"; try "as it is, $b" "$b"; try "--no-sandbox (control), $b" "$b" --no-sandbox; done
[ -z "$before_a" ] || sudo -n sysctl -qw kernel.apparmor_restrict_unprivileged_userns=0
for b in "$@"; do try "user namespaces free, $b" "$b"; done
[ -z "$before_a" ] || sudo -n sysctl -qw kernel.apparmor_restrict_unprivileged_userns="$before_a"
sudo -n sysctl -qw user.max_user_namespaces=0
for b in "$@"; do try "user namespaces off, $b" "$b"; done
sudo -n sysctl -qw user.max_user_namespaces="$before_n"
echo "RESTORED | $(show)"
