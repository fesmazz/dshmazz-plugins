#!/usr/bin/env python3
"""Check rendered diagrams for readability.

Usage: python3 -I docs/claude-sessions/diagrams/tools/diagram_lint.py svg [svg ...]

Fails when text in a diagram overlaps other text, or when a diagram is wider
than two Markdown columns (GitHub scales wider images down until the text is
unreadable; split or re-lay out the diagram instead). Reports, for every
diagram, the smallest font size as it appears inside a GitHub page; open the
SVG or the viewer (docs/diagrams/tools/diagram_viewer.py) for full size. Standard library only.
"""
import re
import sys
import xml.etree.ElementTree as ET
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
PAGE = 880          # usable width of a GitHub Markdown column, px
MAX_WIDTH = 2 * PAGE
NS = "{http://www.w3.org/2000/svg}"


def number(value, default=0.0):
    try:
        return float(re.sub(r"[a-z%]+$", "", value))
    except (TypeError, ValueError):
        return default


def text_boxes(root):
    boxes = []
    for node in root.iter(NS + "text"):
        label = "".join(node.itertext()).strip()
        if not label:
            continue
        size = number(node.get("font-size"), 12)
        x, y = number(node.get("x")), number(node.get("y"))
        width = number(node.get("textLength"), len(label) * size * 0.55)
        boxes.append((x, y - size * 0.8, x + width, y + size * 0.2, size, label))
    return boxes


def overlaps(boxes):
    found = []
    for i, a in enumerate(boxes):
        for b in boxes[i + 1:]:
            if min(a[2], b[2]) - max(a[0], b[0]) > 1.5 and min(a[3], b[3]) - max(a[1], b[1]) > 1.5:
                found.append((a[5][:40], b[5][:40]))
    return found


def curved_connectors(root):
    """Connectors (PlantUML link groups) drawn with a visible curve: a cubic segment whose
    control points sit more than 2 px off the straight line between its end points.
    Self-transitions (an element linked to itself) are exempt."""
    found = 0
    for g in root.iter(NS + "g"):
        gid = g.get("id") or ""
        if not (gid.startswith("link") or g.get("class") == "link"):
            continue
        ends = gid.split("_")[1:]
        if len(ends) == 2 and ends[0] == ends[1]:
            continue  # a self-transition loops back to its own element and cannot be straight
        for node in g.iter(NS + "path"):
            nums = [float(n) for n in re.findall(r"-?\d+(?:\.\d+)?", node.get("d") or "")]
            cmds = re.findall(r"[MC]", node.get("d") or "")
            if "C" not in cmds or len(nums) < 8:
                continue
            x0, y0, rest = nums[0], nums[1], nums[2:]
            bent = False
            while len(rest) >= 6:
                c1x, c1y, c2x, c2y, x3, y3 = rest[:6]
                rest = rest[6:]
                dx, dy = x3 - x0, y3 - y0
                length = (dx * dx + dy * dy) ** 0.5 or 1.0
                for cx, cy in ((c1x, c1y), (c2x, c2y)):
                    if abs(dy * (cx - x0) - dx * (cy - y0)) / length > 2.0:
                        bent = True
                x0, y0 = x3, y3
            found += bent
    return found


def source_of(svg):
    """The .puml a rendered SVG came from (name.svg and name-dark.svg share one)."""
    stem = svg.stem[:-5] if svg.stem.endswith("-dark") else svg.stem
    for folder in (svg.parent / "src", svg.parent.parent / "src"):
        if (folder / f"{stem}.puml").is_file():
            return folder / f"{stem}.puml"
    return None


COLOUR = re.compile(
    r"#[0-9A-Fa-f]{6}\b|#[0-9A-Fa-f]{3}\b|#(?:[A-Z][a-z]+)+\b"            # hex or a named colour (#LightBlue)
    r"|skinparam\s+\w*colou?r\w*(?:<<[^>]*>>)?\s+(?!\$)[A-Za-z]+\b", re.I)   # skinparam ...Color red


def source_problems(src):
    """House rules a source must follow (docs/diagrams.md, 'Lines, people and colours').
    Returns (problems, allowed curved connectors or None)."""
    return text_problems(src.read_text(encoding="utf-8"))


def text_problems(text):
    """The same checks on source text."""
    code = "\n".join(l for l in text.splitlines() if not l.lstrip().startswith("'"))
    out = []
    if not re.search(r"^!include\s+\S*_style\.iuml\s*$", text, re.M):
        out.append("does not include the shared _style.iuml")
    if re.search(r"skinparam\s+actorStyle", code, re.I):
        out.append("overrides the actor style (people are the plain person icon)")
    lt = re.findall(r"skinparam\s+linetype\s+(\w+)", code, re.I)
    if any(v.lower() not in ("ortho", "polyline") for v in lt):
        out.append("sets a curved line type")
    if re.search(r"!pragma\s+layout", code, re.I):
        out.append("changes the layout engine (straight lines need Graphviz)")
    if COLOUR.search(re.sub(r'"[^"\n]*"', '""', code)):
        out.append("names a colour (colours come only from _tokens.iuml)")
    m = re.search(r"^\s*'\s*curves:\s*max\s+(\d+)\s*:\s*\S", text, re.M | re.I)
    return out, (int(m.group(1)) if m else None)


def main(argv):
    paths = [Path(p) for p in argv] or sorted((ROOT / "svg").glob("*.svg"))
    if not paths:
        print("No SVGs to check; run docs/diagrams/tools/render.sh first", file=sys.stderr)
        return 1
    failures = 0
    for path in paths:
        try:
            root = ET.parse(path).getroot()
        except (ET.ParseError, OSError) as err:
            print(f"FAIL {path.name:40} cannot be read: {err}")
            failures += 1
            continue
        box = (root.get("viewBox") or "").split()
        width = number(box[2]) if len(box) == 4 else number(root.get("width"))
        if not width:
            print(f"FAIL {path.name:40} has no viewBox or width; cannot check its size")
            failures += 1
            continue
        boxes = text_boxes(root)
        smallest = min((b[4] for b in boxes), default=0)
        in_page = smallest * min(1.0, PAGE / width)
        clashes = overlaps(boxes)
        problems = []
        src = source_of(path)
        allowed = None
        if src is not None:
            house, allowed = source_problems(src)
            problems += [f"source {src.name} {p}" for p in house]
        bent = curved_connectors(root)
        if bent > (allowed or 0):
            problems.append(f"{bent} curved connector(s), {allowed or 0} allowed; draw straight lines or add "
                            "\"' curves: max <n>: <reason>\" to the source")
        if clashes:
            problems.append(f"{len(clashes)} text overlaps, e.g. {clashes[0]}")
        if width > MAX_WIDTH:
            problems.append(f"width {width:.0f}px > {MAX_WIDTH}px")
        failures += bool(problems)
        mark = "FAIL" if problems else "ok  "
        print(f"{mark} {path.name:40} {width:5.0f}px wide, text {in_page:4.1f}px in page"
              + (" — " + "; ".join(problems) if problems else ""))
    if failures:
        print(f"{failures} diagram(s) fail the readability check", file=sys.stderr)
        return 1
    print(f"All {len(paths)} diagrams pass the readability check")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
