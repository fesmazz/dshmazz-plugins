#!/bin/sh
# Measuring version of the launcher (BT-2 to BT-4, BT-10). The browser provider of DSH starts it
# in place of Chromium. $PROOF is written in by run.sh; the file "mode" there picks the variant:
#   control  the provider's own flags without those that the loop below drops
#   held     the rules of the specification
#   *-hints  the same two, without --disable-background-networking, to test hints
#   held-pref  the same, and the browser profile asks for no downloads
PROOF=__PROOF__
MODE=$(cat "$PROOF/mode"); FILTER=$(cat "$PROOF/filter-port"); BROWSER=$(cat "$PROOF/browser")
data=
n=$#
while [ "$n" -gt 0 ]; do
  a=$1; shift; n=$((n-1))
  case $a in
    --no-sandbox|--disable-setuid-sandbox|--disable-seccomp*|--disable-namespace-sandbox|--disable-gpu-sandbox|--no-zygote*|--single-process) continue ;;
    --no-proxy-server|--proxy-*|--host-resolver-rules*|--host-rules*|--remote-debugging-port*|--disable-web-security|--allow-file-access*) continue ;;
    --disable-background-networking) case $MODE in *-hints) continue ;; esac ;;
    --user-data-dir=*) data=${a#*=} ;;
  esac
  set -- "$@" "$a"
done
case $MODE in control*) ;; *)
  set -- "--proxy-server=http://127.0.0.1:$FILTER" '--proxy-bypass-list=<-loopback>' \
    '--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE 127.0.0.1' \
    --force-webrtc-ip-handling-policy=disable_non_proxied_udp --webrtc-ip-handling-policy=disable_non_proxied_udp \
    --disable-quic "$@" ;;
esac
if [ "$MODE" = held-pref ] && [ -n "$data" ]; then
  mkdir -p "$data/Default"
  echo '{"download_restrictions":3,"download":{"prompt_for_download":false}}' > "$data/Default/Preferences"
fi
mkdir -p "$PROOF/browser-home"
exec env -i PATH=/usr/bin:/bin HOME="$PROOF/browser-home" LANG=C.UTF-8 "$BROWSER" "$@"
