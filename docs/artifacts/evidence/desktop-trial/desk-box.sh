#!/bin/bash
# Way 2: a container without root rights, started by the user of DSH itself.
[ $# = 0 ] || exit 64
HOME=$(getent passwd "$(id -u)" | cut -d: -f6)
export HOME XDG_RUNTIME_DIR=/run/user/$(id -u) DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/$(id -u)/bus
exec podman run --rm -i --init --network=none --user=desk --cap-drop=all --security-opt=no-new-privileges \
  --shm-size=256m --pids-limit=400 --memory=2g -e DESK_OUT=/out \
  -v /srv/box-out:/out -v /opt/trial:/opt/trial:ro localhost/desk-trial /opt/trial/desk-session.sh
