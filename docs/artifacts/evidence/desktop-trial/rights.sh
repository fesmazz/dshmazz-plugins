#!/bin/bash
# What the user of DSH may do. Every line but the fixed command must be refused.
say() { echo "CASE | rights | $1 | $2 | $3"; }
refused() { local what=$1; shift; if out=$("$@" 2>&1 < /dev/null); then say "$what" FAIL "$(echo "$out" | tr '\n' ' ' | cut -c1-200)"; else say "$what" pass ""; fi; }
refused "no other command as root" sudo -n id
refused "no shell as the user of the desktop" sudo -n -u desk id
refused "the fixed command takes no argument" sudo -n /usr/local/sbin/desk-enter x
refused "no write to the fixed command" test -w /usr/local/sbin/desk-enter
refused "no write to the tools of the desktop" test -w /opt/trial/desk-session.sh
refused "no container service with root rights" docker ps
groups=$(id -nG); [ "$groups" = dshuser ] && say "no further group" pass "" || say "no further group" FAIL "$groups"
[ "$(podman info --format '{{.Host.Security.Rootless}}' 2>&1)" = true ] && say "podman runs without root rights" pass "" || say "podman runs without root rights" FAIL "$(podman info 2>&1 | tail -2 | tr '\n' ' ' | cut -c1-200)"
echo "NOTE | rights | rule | $(sudo -n -l 2>&1 | tail -1 | xargs)"
