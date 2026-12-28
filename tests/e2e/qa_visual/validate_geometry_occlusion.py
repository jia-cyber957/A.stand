#!/usr/bin/env python3
"""Synthetic validation for the occlusion-aware PRECISE_JS in qa_visual/geometry.py.

Rewritten for Pool A final-blocker recheck #2. The rejected loose version treated
a backgroundImage or an alpha>=0.99 background as an automatic exemption; this
validator now also demands the adversarial negatives: backgroundImage-only,
translucent background, translucent covering element, and translucent ancestor
must all stay FLAGGED, while a proven-opaque cover (alpha x opacity product)
clears only the covered background line. Same-layer, overlay-internal and
cross-edge-clipped positives must stay flagged.

Usage: python tests/e2e/qa_visual/validate_geometry_occlusion.py  (420s watchdog)
Evidence JSON goes to QA_EVIDENCE_DIR/geometry-occlusion-validation.json if set."""
import json, os, sys, threading
from pathlib import Path

REPO = Path(__file__).resolve().parents[3]
sys.dont_write_bytecode = True
sys.path.insert(0, str(REPO / "tests" / "e2e"))
os.environ.setdefault("QA_ALLOW_PAID", "0")
os.environ.setdefault("QA_GEOM_PROBE_JS",
                      str(Path.home() / ".gemini" / "config" / "skills" / "dev-daily" / "scripts" / "geom_probe.js"))
if not Path(os.environ["QA_GEOM_PROBE_JS"]).is_file():
    alt = Path.home() / ".gemini" / "config" / "skills" / "dev-daily" / "scripts" / "geom_probe.js"
    os.environ["QA_GEOM_PROBE_JS"] = str(alt)

from qa_visual.geometry import PRECISE_JS  # noqa: E402
from playwright.sync_api import sync_playwright  # noqa: E402

watchdog = threading.Timer(420, lambda: (print("QA_TIMEOUT", file=sys.stderr), os._exit(124)))
watchdog.daemon = True
watchdog.start()

BG = '<div style="position:absolute;left:10px;top:10px;font-size:20px">Background Heading</div>'
TXT = '<span style="position:absolute;left:10px;top:10px;font-size:20px">Overlay Item Text</span>'


def overlay(style, inner=TXT, wrap_style=""):
    return (f'<div style="position:absolute;left:5px;top:5px;width:340px;height:90px;z-index:30;{style}">'
            f'{inner}</div>')


CASES = {
    # --- proven-opaque covers: background line hidden -> no overlap flagged
    "opaque-overlay-covers-background": (
        BG + overlay("background:#fff"), lambda o: not o),
    "opaque-rgba255-overlay-covers-background": (
        BG + overlay("background:rgba(255,255,255,1)"), lambda o: not o),
    # --- adversarial negatives: must stay flagged (the rejected version passed these)
    "backgroundimage-only-not-exempt": (
        BG + overlay("background-image:linear-gradient(#fff,#fff)"), lambda o: bool(o)),
    "translucent-background-not-exempt": (
        BG + overlay("background:rgba(255,255,255,0.5)"), lambda o: bool(o)),
    "near-opaque-0995-background-not-exempt": (
        BG + overlay("background:rgba(255,255,255,0.995)"), lambda o: bool(o)),
    "transparent-overlay-not-exempt": (
        BG + overlay("background:transparent"), lambda o: bool(o)),
    "opaque-bg-but-element-opacity-half-not-exempt": (
        BG + overlay("background:#fff;opacity:0.5"), lambda o: bool(o)),
    "opaque-bg-but-ancestor-opacity-half-not-exempt": (
        BG + f'<div style="opacity:0.5">{overlay("background:#fff")}</div>', lambda o: bool(o)),
    "partial-cover-one-sample-uncovered-stays-flagged": (
        # overlay covers only the left part of the intersection samples
        BG + '<div style="position:absolute;left:5px;top:5px;width:60px;height:90px;'
             'background:#fff;z-index:30"><span style="position:absolute;left:5px;top:9px;'
             'font-size:20px;white-space:nowrap">Partial Cover Text Here</span></div>', lambda o: bool(o)),
    # --- positives that must stay flagged
    "same-layer-overlap-flagged": (
        '<div style="position:absolute;left:10px;top:10px;font-size:20px">First Line Text</div>'
        '<div style="position:absolute;left:12px;top:12px;font-size:20px">Second Line Text</div>',
        lambda o: bool(o)),
    "overlay-internal-overlap-flagged": (
        '<div style="position:absolute;left:5px;top:5px;width:340px;height:90px;background:#fff;z-index:30">'
        '<span style="position:absolute;left:10px;top:10px;font-size:20px">Inner One Text</span>'
        '<span style="position:absolute;left:12px;top:12px;font-size:20px">Inner Two Text</span></div>',
        lambda o: bool(o)),
    "cross-edge-clipped-text-still-flagged": (
        # visible clipped portion of line A overlaps B: real visible overprint
        '<div style="position:absolute;left:10px;top:10px;width:120px;height:24px;overflow:hidden">'
        '<div style="font-size:20px;white-space:nowrap">Clipped Cross Edge Text</div></div>'
        '<div style="position:absolute;left:12px;top:12px;font-size:20px">Overlapping Text</div>',
        lambda o: bool(o)),
    "clipped-away-line-not-flagged": (
        # second line fully clipped out of its overflow box; no visible overlap
        '<div style="position:absolute;left:10px;top:10px;width:300px;height:24px;overflow:hidden">'
        '<div style="font-size:20px">Visible Line Text</div>'
        '<div style="font-size:20px">Hidden Clipped Line</div></div>'
        '<div style="position:absolute;left:290px;top:60px;font-size:20px">Far Away Text</div>',
        lambda o: not o),
}

results = {}
try:
    with sync_playwright() as pw:
        browser = pw.chromium.launch(headless=True, channel=os.environ.get("QA_BROWSER_CHANNEL", "chrome"))
        try:
            for name, (body, expect) in CASES.items():
                page = browser.new_page(viewport={"width": 800, "height": 300})
                try:
                    page.set_content(f"<html><body style='margin:0'>{body}</body></html>")
                    page.wait_for_timeout(300)
                    issues = page.evaluate(PRECISE_JS, "body")
                    overlaps = [i for i in issues if i.get("type") == "text-overlap"]
                    results[name] = {"pass": bool(expect(overlaps)), "overlaps": overlaps}
                finally:
                    page.close()
        finally:
            browser.close()
finally:
    watchdog.cancel()

print(json.dumps({k: {"pass": v["pass"], "overlapCount": len(v["overlaps"])} for k, v in results.items()},
                 ensure_ascii=False, indent=1))
evid = os.environ.get("QA_EVIDENCE_DIR")
if evid:
    p = Path(evid) / "geometry-occlusion-validation.json"
    p.parent.mkdir(parents=True, exist_ok=True)
    p.write_text(json.dumps(results, ensure_ascii=False, indent=1), encoding="utf-8")
    print(f"EVIDENCE {p}")
assert all(r["pass"] for r in results.values()), "synthetic occlusion validation FAILED"
print("SYNTHETIC_OCCLUSION_VALIDATION_PASS")
