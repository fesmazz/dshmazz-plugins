#!/bin/bash -p
# Way 1: the one command that the user of DSH may run as root. It takes no argument, drops to
# the user `desk` and gives it no network, own process numbers and an own /tmp.
[ $# = 0 ] || exit 64
cd /
exec /usr/bin/env -i PATH=/usr/bin:/bin /usr/bin/unshare --net --pid --ipc --mount --fork --kill-child --mount-proc \
  /bin/bash -pc 'mount -t tmpfs -o mode=1777,nosuid,nodev tmpfs /tmp && ip link set lo up &&
  exec setpriv --reuid=desk --regid=desk --clear-groups --no-new-privs --bounding-set=-all --inh-caps=-all \
  env DESK_OUT=/srv/desk-out /opt/trial/desk-session.sh'
