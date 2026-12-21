#!/usr/bin/env bash
# Render this plugin's UML2 diagrams (src/*.puml -> svg/{name,name-dark}.svg) with the pinned PlantUML release
# on Java, with Graphviz `dot` for layout, then lint the result.
# Usage: render.sh          render and lint
#        render.sh --check  fail if any SVG is missing or older than its source or the shared style
# Downloads nothing: if the jar is missing, fetch the pinned release (URL below) into the cache folder.
set -euo pipefail
PLANTUML_VERSION="1.2024.7"
PLANTUML_SHA256="e34c12bbe9944f1f338ca3d88c9b116b86300cc8e90b35c4086b825b5ae96d24"
PLANTUML_URL="https://github.com/plantuml/plantuml/releases/download/v${PLANTUML_VERSION}/plantuml-${PLANTUML_VERSION}.jar"
here="$(cd "$(dirname "$0")/.." && pwd)"
jar="${XDG_CACHE_HOME:-$HOME/.cache}/plantuml/plantuml-${PLANTUML_VERSION}.jar"
[ -f "$jar" ] || { echo "Missing $jar: fetch $PLANTUML_URL there" >&2; exit 1; }
sha256() { if command -v sha256sum >/dev/null; then sha256sum "$1"; else shasum -a 256 "$1"; fi | cut -d' ' -f1; }
actual="$(sha256 "$jar")"
[ "$actual" = "$PLANTUML_SHA256" ] || { echo "PlantUML checksum mismatch: $actual" >&2; exit 1; }
if [ "${1:-}" = "--check" ]; then
  bad=0
  for src in "$here"/src/[!_]*.puml; do
    svg="$here/svg/$(basename "${src%.puml}").svg"
    for s in "$svg" "${svg%.svg}-dark.svg"; do
      if [ ! -f "$s" ] || [ "$src" -nt "$s" ] || [ "$here/src/_style.iuml" -nt "$s" ] || [ "$here/src/_tokens.iuml" -nt "$s" ]; then echo "stale: $s" >&2; bad=1; fi
    done
  done
  exit $bad
fi
command -v dot >/dev/null || { echo "Graphviz is missing: install it so that 'dot' is on PATH" >&2; exit 1; }
command -v java >/dev/null || { echo "Java is missing: install a Java runtime so that 'java' is on PATH" >&2; exit 1; }
mkdir -p "$here/svg"
java -Djava.awt.headless=true -jar "$jar" -tsvg -failfast2 -o "$here/svg" "$here"/src/[!_]*.puml
tmp="$(mktemp -d)"; trap 'rm -rf "$tmp"' EXIT
java -Djava.awt.headless=true -jar "$jar" -tsvg -failfast2 -DDARK=1 -o "$tmp" "$here"/src/[!_]*.puml
for f in "$tmp"/*.svg; do mv "$f" "$here/svg/$(basename "${f%.svg}")-dark.svg"; done
python3 -I - "$here/svg" <<'PY'
import pathlib, re, sys
for svg in pathlib.Path(sys.argv[1]).glob("*.svg"):
    t = svg.read_text(encoding="utf-8")
    n = re.sub(r'\s+contentStyleType="[^"]*"', "", t)
    n = re.sub(r'style="width:\d+px;height:\d+px;', 'style="', n, count=1)
    if n != t:
        svg.write_text(n, encoding="utf-8")
PY
echo "Rendered $(ls "$here"/svg/*.svg | wc -l | tr -d ' ') SVGs (light and dark)"
python3 -I "$here/tools/diagram_lint.py" "$here"/svg/*.svg
