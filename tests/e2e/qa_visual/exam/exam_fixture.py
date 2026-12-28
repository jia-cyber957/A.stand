"""§0 — 开考前置：夹具必须同时渲染供应商页的 4 个区 + 至少 1 个 CLI 有 2 个以上账号."""
import json

from ..pages import open_page
from ..shots import snap
from ..state import check, note, track
from .exam_common import signed_sides, signed_zones


def exam_fixture_zones(page):
    """EX0.1 / EX0.2 — the fixture must render every provider zone at the same time."""
    track["page"] = "exam:fixture"
    open_page(page, "providers")
    page.wait_for_timeout(700)
    raw = signed_zones(page)
    zones = raw["zones"]
    queue = zones.get("队列在用")
    signed = zones.get("已登录")
    signed_out = zones.get("未登录")
    sides = signed_sides(signed)
    signed_grids = sides["all"]
    with_quota = sides["above"]
    without_quota = sides["below"]
    queue_engines = [c["engine"] for g in ((queue or {}).get("grids") or []) for c in g["cards"]]
    signed_out_compact = [c for g in ((signed_out or {}).get("grids") or []) for c in g["compact"]]
    multi_account = [r for r in raw["accountRows"] if r["badges"] >= 2]

    check("EX0.1", "夹具同时渲染供应商页 4 个区：队列在用(≥1 引擎) / 已登录·有额度(≥1) / 居中圆点分隔线 / 已登录·无额度(≥1) / 未登录(≥1 已安装未登录 CLI)",
          bool(queue) and bool(queue_engines) and bool(signed) and bool(with_quota)
          and (signed or {}).get("dot", 0) >= 1 and bool(without_quota)
          and bool(signed_out) and bool(signed_out_compact),
          json.dumps({"zones": [z["title"] for z in raw["zones"].values()],
                      "queueEngines": queue_engines,
                      "signedWithQuota": [[c["name"] for c in g["cards"]] for g in with_quota],
                      "signedWithoutQuota": [[c["name"] for c in g["cards"]] for g in without_quota],
                      "dividerDot": (signed or {}).get("dot", 0),
                      "signedOut": [c["name"] for c in signed_out_compact]},
                     ensure_ascii=False)[:900])

    check("EX0.1b", "已登录区严格 3 列（上下两段各 3 轨），分隔线居中圆点存在",
          all(g["cols"] == 3 for g in signed_grids) and len(signed_grids) == 2
          and (signed or {}).get("dot", 0) >= 1,
          json.dumps({"grids": [{"cls": g["cls"], "cols": g["cols"], "cards": len(g["cards"])} for g in signed_grids],
                      "dot": (signed or {}).get("dot", 0)}, ensure_ascii=False)[:600])
    note("EX0.INFO", "多账号 CLI（用于 主/备1 圆标与 ≡ 拖拽）",
         json.dumps(multi_account, ensure_ascii=False))
    return raw
