"""The pool-A #29～#36 third-layer exam orchestrator (§0～§6).

Every phase is isolated: a raising phase becomes a FAIL entry instead of killing
the run, so the summary always reports a truthful PASS/FAIL total.
"""
import json

from ..fixtures import api
from ..state import check, note
from .exam_common import close_modal
from .exam_detail import exam_detail
from .exam_fixture import exam_fixture_zones
from .exam_legacy_zero import exam_legacy_zero
from .exam_observability import exam_observability
from .exam_portal48 import exam_portal48
from .exam_providers import exam_providers
from .exam_roles import exam_roles
from .exam_settings import exam_settings
from .exam_topbar import exam_topbar
from .exam_tray import exam_tray
from .exam_upstreams import exam_upstreams

# §0.3 — at least one CLI must own 2+ accounts so the 主/备1 badges and the ≡ drag
# have something real to sort. The engine must support isolated account directories
# (`isolation.supported`), otherwise the backend refuses the second account.
MULTI_ACCOUNT_ENGINE = "opencode"
MULTI_ACCOUNT_LABEL = "QA 考试备用号"


def run_exam(browser, page, base, token, paths):
    """Run §0～§6 and return the per-phase results."""
    results = {}
    created_profile = ""
    phases = [
        ("EX0.EXC", "§0 夹具分区", lambda: exam_fixture_zones(page)),
        ("EX1.TOPBAR.EXC", "§1/#33 顶栏", lambda: exam_topbar(page)),
        ("EX1.PROVIDERS.EXC", "§1/#34 供应商页", lambda: exam_providers(page, base, token)),
        ("EX1.DETAIL.EXC", "§1/#30 详情弹窗", lambda: exam_detail(page)),
        ("EX1.ROLES.EXC", "§1/#30 角色与队列", lambda: exam_roles(page, browser, base, token, MULTI_ACCOUNT_ENGINE)),
        ("EX1.OBS.EXC", "§1/#35 观测页", lambda: exam_observability(page)),
        ("EX1.SETTINGS.EXC", "§1/#36 全局设置", lambda: exam_settings(page, base, token)),
        ("EX1.UPSTREAMS.EXC", "§1/#32 上游接入页", lambda: exam_upstreams(page, base, token, paths["tmpRoot"])),
        ("EX1.TRAY.EXC", "§1/#31 托盘与更新弹窗", lambda: exam_tray(browser, base, token)),
        ("EX48.EXC", "§1/#48 全局 Portal 四处几何", lambda: exam_portal48(browser, base, token)),
        ("EX3.ZERO.EXC", "§3/§6 全站旧元素清零", lambda: exam_legacy_zero(page)),
    ]
    try:
        try:
            extra = api(base, token, f"/api/cli-engines/{MULTI_ACCOUNT_ENGINE}/accounts", "POST",
                        {"label": MULTI_ACCOUNT_LABEL})
            created_profile = (extra.get("profile") or {}).get("id") or ""
            page.reload(wait_until="domcontentloaded")
            page.wait_for_selector('.sidebar-foot [data-action="toggle-master"]', timeout=20000)
        except Exception as exc:  # noqa: BLE001
            note("EX0.ACCOUNT", "多账号夹具创建失败", str(exc)[:200])

        for cid, title, fn in phases:
            try:
                # A leftover overlay from the previous phase intercepts pointer events and
                # would turn the next stage into a false failure.
                close_modal(page)
                results[cid] = fn()
            except Exception:  # noqa: BLE001
                import traceback
                check(cid, f"{title}（异常必须计为 FAIL，不得静默跳过）", False,
                      traceback.format_exc()[-1400:])
                results[cid] = None
                try:
                    close_modal(page)
                except Exception:  # noqa: BLE001
                    pass
    finally:
        if created_profile:
            try:
                api(base, token,
                    f"/api/cli-engines/{MULTI_ACCOUNT_ENGINE}/accounts/{created_profile}", "DELETE")
            except Exception as exc:  # noqa: BLE001
                note("EX0.CLEAN", "删除 QA 考试备用账号", str(exc)[:160])
    return results
