"""#33 — the single 38px topbar (extracted verbatim from the previous single-file suite)."""
import json

from .config import WINDOW_GLYPHS
from .geometry import exempt_window_glyphs, geom, topbar_evidence
from .shots import snap_el
from .state import check, track

def zone0_topbar(page):
    """#33 — one 38px single-row topbar for the whole site (no breadcrumb, no second header).

    Also settles the `unexpected-wrap` verdict on the — □ × window controls: geom_probe's
    box-height heuristic flags them because the icon-only button is stretched to the topbar
    height. The exemption is only granted when a real per-line measurement shows exactly one
    glyph line that fits inside its button — a genuinely squeezed button would fail here.
    """
    track["page"] = "zone0"
    evidence = topbar_evidence(page)
    raw = geom(page) or []
    kept, exempted = exempt_window_glyphs(raw, evidence)
    buttons = evidence.get("buttons") or []
    rects = [b["rect"] for b in buttons if b.get("rect")]
    overlaps = []
    for i in range(len(rects)):
        for j in range(i + 1, len(rects)):
            a, b = rects[i], rects[j]
            ox = min(a[0] + a[2], b[0] + b[2]) - max(a[0], b[0])
            oy = min(a[1] + a[3], b[1] + b[3]) - max(a[1], b[1])
            if ox > 1 and oy > 1:
                overlaps.append([a, b])
    bar = evidence.get("topbarRect")
    inside = []
    for b in buttons:
        r = b.get("rect")
        if not r or not bar:
            inside.append(False)
            continue
        inside.append(r[0] >= bar[0] - 1 and r[0] + r[2] <= bar[0] + bar[2] + 1
                      and r[1] >= bar[1] - 1 and r[1] + r[3] <= bar[1] + bar[3] + 1)
    check("Z0.1", "全站单行 38px 顶栏：高度=38px、全站仅 1 个 <header>、无面包屑/第二 header、拖拽区存在",
          evidence.get("topbarHeight") == 38 and evidence.get("headerCount") == 1
          and evidence.get("contentHeaderCount") == 0 and evidence.get("crumbCount") == 0
          and evidence.get("topbarInMain") is True and evidence.get("dragRegion") is True,
          json.dumps({k: evidence.get(k) for k in ("topbarHeight", "headerCount", "contentHeaderCount",
                                                   "crumbCount", "crumbText", "topbarInMain", "dragRegion")},
                     ensure_ascii=False))
    glyphs_ok = (len(buttons) == 3
                 and all(b.get("text") in WINDOW_GLYPHS for b in buttons)
                 and all(b.get("lines") == 1 and b.get("fits") and b.get("rects", 0) >= 1 for b in buttons)
                 and all(inside) and not overlaps)
    check("Z0.2", "顶栏窗口按钮 — □ × 均为单行字形、完整落在按钮与顶栏内、互不重叠（unexpected-wrap 属盒高启发式误报）",
          glyphs_ok and len(exempted) == 3 and not [x for x in kept if x.get("type") == "unexpected-wrap"],
          json.dumps({"buttons": buttons, "inside": inside, "overlaps": overlaps,
                      "exempted": exempted, "remainingWrap": [x for x in kept if x.get("type") == "unexpected-wrap"]},
                     ensure_ascii=False)[:1200])
    snap_el(page, "header.topbar", "z0-topbar.png")
    return evidence
