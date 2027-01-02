#!/bin/sh
# In place of a browser for `run.sh --dry`: it passes the self-check and cannot open a page.
for a in "$@"; do case $a in
  --version) echo 'Stand-in 0.0'; exit 0 ;;
  --dump-dom) echo '<html><head></head><body></body></html>'; exit 0 ;;
esac; done
echo 'this is no browser' >&2
exit 1
