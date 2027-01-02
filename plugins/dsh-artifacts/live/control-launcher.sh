#!/bin/sh
# The browser of the control: the flags of DSH's provider, without the filter. Two flags are left out:
# --no-sandbox, and --disable-background-networking, which would turn hints such as prefetch off.
n=$#
while [ "$n" -gt 0 ]; do
  a=$1; shift; n=$((n-1))
  case $a in --no-sandbox|--disable-background-networking) continue ;; esac
  set -- "$@" "$a"
done
exec env -i PATH=/usr/bin:/bin LANG=C.UTF-8 HOME='__HOME__' '__BROWSER__' "$@"
