#!/bin/bash
# The desktop: a screen without a monitor, a window manager, two test apps and the driver.
# Its input and output belong to the driver alone. Runs as the user of the desktop.
set -u
export DISPLAY=:77 HOME=/tmp/home XDG_RUNTIME_DIR=/tmp/run XDG_SESSION_TYPE=x11 GDK_BACKEND=x11 NO_AT_BRIDGE=0 ACCESSIBILITY_ENABLED=1
export CUA_DRIVER_RS_TELEMETRY_ENABLED=false CUA_DRIVER_RS_UPDATE_CHECK=false LANG=C.UTF-8
if [ "${1:-}" != inner ]; then
  mkdir -p "$HOME" "$XDG_RUNTIME_DIR"; chmod 700 "$HOME" "$XDG_RUNTIME_DIR"; mkdir -p -m 1777 /tmp/.X11-unix
  rm -f "$DESK_OUT"/*.jsonl "$DESK_OUT"/*.log
  Xvfb :77 -screen 0 1280x800x24 -nolisten tcp < /dev/null > "$DESK_OUT/xvfb.log" 2>&1 &
  for _ in $(seq 50); do [ -S /tmp/.X11-unix/X77 ] && break; sleep 0.1; done
  dbus-run-session -- "$0" inner
  exit
fi
quiet() { "$@" < /dev/null >> "$DESK_OUT/apps.log" 2>&1 & }
quiet openbox
quiet python3 /opt/trial/app/gtk_app.py
app=/opt/trial/electron
quiet "$app/node_modules/electron/dist/electron" --force-renderer-accessibility --disable-gpu "$app"
for _ in $(seq 60); do [ -s "$DESK_OUT/electron.jsonl" ] && break; sleep 0.1; done
if [ ! -s "$DESK_OUT/electron.jsonl" ]; then
  echo "Electron did not start with its sandbox" >> "$DESK_OUT/apps.log"
  quiet "$app/node_modules/electron/dist/electron" --no-sandbox --force-renderer-accessibility --disable-gpu "$app"
  for _ in $(seq 80); do [ -s "$DESK_OUT/electron.jsonl" ] && break; sleep 0.1; done
fi
for _ in $(seq 150); do [ -s "$DESK_OUT/gtk.jsonl" ] && break; sleep 0.1; done
# The driver finishes a running call before it ends. So its input goes through a second process:
# when DSH closes it, or the driver ends, everything of this desktop is killed at once.
mkfifo /tmp/line
/opt/trial/bin/cua-driver mcp < /tmp/line 2>> "$DESK_OUT/driver.log" &
cat <&0 > /tmp/line &
wait -n -p ended
echo "the line to DSH or the driver ended, $?" >> "$DESK_OUT/apps.log"
kill -KILL -1
