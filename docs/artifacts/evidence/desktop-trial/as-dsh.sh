#!/bin/bash
# Run a command as the user of DSH, with a clean environment.
id=$(id -u dshuser) home=$(getent passwd dshuser | cut -d: -f6)
cd / && exec sudo -u dshuser env -i PATH="$PATH" HOME="$home" LANG=C.UTF-8 XDG_RUNTIME_DIR="/run/user/$id" DBUS_SESSION_BUS_ADDRESS="unix:path=/run/user/$id/bus" "$@"
