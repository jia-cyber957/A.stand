"""§1 上游接入页 / §6 客户端自注册图标 — 上游接入（#32）。"""
import base64
import json
import re
from pathlib import Path

from ..fixtures import api, mcp_post
from ..pages import open_page
from ..shots import snap_el
from ..state import check, note, track

# A 1x1 PNG — the smallest valid raster the icon route accepts.
PNG_1PX = base64.b64decode(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==")

CLIENT_ROW_JS = r"""
() => [...document.querySelectorAll('.client-row')].map((row) => {
  const avatar = row.querySelector('.client-avatar');
  const img = avatar?.querySelector('img.client-avatar-img');
  const svg = avatar?.querySelector('svg');
  return {
    id: row.dataset.client || '',
    name: row.querySelector('.client-name')?.textContent.trim() || '',
    hasImg: !!img,
    imgSrc: img ? (img.getAttribute('src') || '').slice(0, 40) : '',
    imgIsDataUrl: !!(img && (img.getAttribute('src') || '').startsWith('data:image/')),
    imgIconKey: img?.dataset.iconKey || '',
    hasSvgFallback: !!svg,
    svgCount: avatar?.querySelectorAll('svg').length || 0,
  };
})
"""


def _register_client(base, token, icon_path, name="Acme Cursor"):
    """Create a client slot and let it self-register its brand name + icon over MCP.

    `clientInfo.name` must NOT collide with a built-in client preset: the backend maps a
    preset-shaped name onto the preset label (`matchClientPreset`), which would overwrite
    the brand name the client reports. The brand name itself is reported through
    `clientInfo.clientName`.
    """
    created = api(base, token, "/api/clients", "POST", {"label": "QA 上游自注册", "iconKey": "generic"})
    client = (created or {}).get("client") or {}
    client_token = (created or {}).get("token") or created.get("token") or ""
    client_id = client.get("id") or ""
    if not client_token or not client_id:
        return {"ok": False, "why": "client creation returned no token/id", "created": created}
    session, _ = mcp_post(base, client_token, {
        "jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {
            "protocolVersion": "2025-06-18", "capabilities": {},
            "clientInfo": {"name": "Acme QA CLI", "version": "9.9.9-qa",
                           "clientName": name, "clientIcon": "cursor",
                           "clientIconPath": str(icon_path)}}})
    mcp_post(base, client_token, {"jsonrpc": "2.0", "method": "notifications/initialized"}, session)
    return {"ok": True, "clientId": client_id, "clientToken": client_token}


# ── EX6.13 — the /api/state path-leak judgement ────────────────────────────────
# One judgement function, used by the real assertion AND by the negative self-check,
# so the assertion can never silently degenerate into "nothing matched, therefore pass".
#
# `dataDir` / `daemon.bridgeScript` / `daemon.rulesFile` are OUT of scope by the exam
# paper (they feed the settings page's 『数据目录』 display + copy feature); they are
# listed truthfully in the ledger detail instead of being hidden.
#
# The judgement ALSO refuses an EMPTY `clients[]` array: with no client row there is
# nothing to scan, so a vacuously-green "no path leak found" would be a false pass.
# `clientCount > 0` is therefore part of the verdict, and the empty payload is part of
# the negative self-check.
DRIVE_PATH_RE = re.compile(r"(?<![A-Za-z0-9_])[A-Za-z]:[\\/]")
UNC_PATH_RE = re.compile(r"\\\\")
DOTDOT_MARK = ".."
OUT_OF_SCOPE_KEYS = {"dataDir", "bridgeScript", "rulesFile"}


def _iter_strings(node, path=""):
    """Yield (json-path, string) for every string inside a decoded JSON value."""
    if isinstance(node, dict):
        for key, value in node.items():
            yield from _iter_strings(value, f"{path}.{key}" if path else str(key))
    elif isinstance(node, list):
        for index, value in enumerate(node):
            yield from _iter_strings(value, f"{path}[{index}]")
    elif isinstance(node, str):
        yield path, node


def _find_key_paths(node, key, path=""):
    """Every json-path at which `key` appears as an object key."""
    hits = []
    if isinstance(node, dict):
        for name, value in node.items():
            child = f"{path}.{name}" if path else str(name)
            if name == key:
                hits.append(child)
            hits.extend(_find_key_paths(value, key, child))
    elif isinstance(node, list):
        for index, value in enumerate(node):
            hits.extend(_find_key_paths(value, key, f"{path}[{index}]"))
    return hits


def _is_out_of_scope(path):
    return path.rsplit(".", 1)[-1] in OUT_OF_SCOPE_KEYS


def local_path_reasons(value):
    """Why a string looks like a local absolute path (empty list = clean)."""
    reasons = []
    if DRIVE_PATH_RE.search(value):
        reasons.append("drive-absolute")
    if UNC_PATH_RE.search(value):
        reasons.append("unc")
    if DOTDOT_MARK in value:
        reasons.append("dotdot")
    return reasons


def audit_state_clients(state):
    """Audit the `clients[]` array of a decoded /api/state payload."""
    clients = (state or {}).get("clients")
    if not isinstance(clients, list):
        return {"ok": False, "why": "state.clients is not an array", "clientCount": 0,
                "scannedStrings": 0, "iconKeyHits": [], "pathHits": []}
    if not clients:
        # EX6.13 defence: an empty array scans nothing, so it must NOT be judged
        # as "no leak found" — that would be a vacuously green assertion.
        return {"ok": False, "why": "state.clients is empty (nothing to audit)", "clientCount": 0,
                "scannedStrings": 0, "iconKeyHits": [], "pathHits": []}
    icon_key_hits = []
    path_hits = []
    scanned = 0
    for index, client in enumerate(clients):
        icon_key_hits.extend(_find_key_paths(client, "clientIconPath", f"clients[{index}]"))
        for path, value in _iter_strings(client, f"clients[{index}]"):
            if _is_out_of_scope(path):
                continue
            scanned += 1
            reasons = local_path_reasons(value)
            if reasons:
                path_hits.append({"path": path, "reasons": reasons, "value": value[:120]})
    return {"ok": not icon_key_hits and not path_hits, "clientCount": len(clients),
            "scannedStrings": scanned, "iconKeyHits": icon_key_hits, "pathHits": path_hits}


def out_of_scope_entries(state):
    """The three fields the exam puts out of scope - listed, never hidden."""
    entries = []
    for path in ("dataDir", "daemon.bridgeScript", "daemon.rulesFile"):
        node = state
        for part in path.split("."):
            node = node.get(part) if isinstance(node, dict) else None
            if node is None:
                break
        if isinstance(node, str) and node:
            entries.append({"path": path, "value": node})
    return entries


# A synthetic state that MUST be rejected: the forbidden key, a drive-letter path,
# a UNC path and a `..` traversal.
FAKE_LEAKY_STATE = {
    "clients": [
        {"id": "qa-leak", "label": "QA 泄漏客户端", "clientIconPath": "C:" + "\\Users\\" + "x\\icon.png"},
        {"id": "qa-leak-2", "label": "\\\\server\\share\\icon.png", "note": "../escape/icon.png"},
    ],
    "dataDir": "C:" + "\\Users\\" + "x\\AppData\\Roaming\\A.stand",
    "daemon": {"bridgeScript": "C:\\repo\\dist\\stdio-bridge.mjs",
               "rulesFile": "C:\\repo\\plugin\\rules\\AGENTS.md"},
}
# A synthetic clean state that MUST be accepted (proves the judge is not always-false).
FAKE_CLEAN_STATE = {
    "clients": [
        {"id": "qa-clean", "label": "QA 干净客户端", "clientName": "Acme Cursor",
         "clientIcon": "cursor", "hasClientIcon": True, "maskedToken": "sk-****abcd"},
    ],
}
# A synthetic EMPTY state that MUST be rejected: with zero client rows the scan
# proves nothing, so the verdict must be "not audited", never "clean".
FAKE_EMPTY_STATE = {"clients": []}


def ex613_selfcheck():
    """Negative self-check of the EX6.13 judgement function.

    The leaky fixture must be rejected (with all three path shapes detected), the
    clean fixture must be accepted, and the empty fixture must be rejected as
    well — otherwise EX6.13 as a whole must FAIL.
    """
    leaky = audit_state_clients(FAKE_LEAKY_STATE)
    clean = audit_state_clients(FAKE_CLEAN_STATE)
    empty = audit_state_clients(FAKE_EMPTY_STATE)
    reasons = set()
    for hit in leaky.get("pathHits") or []:
        reasons.update(hit.get("reasons") or [])
    ok = (leaky.get("ok") is False
          and bool(leaky.get("iconKeyHits"))
          and {"drive-absolute", "unc", "dotdot"} <= reasons
          and clean.get("ok") is True
          and empty.get("ok") is False
          and empty.get("clientCount") == 0)
    return {"ok": ok, "leaky": leaky, "clean": clean, "empty": empty,
            "detectedReasons": sorted(reasons)}


def exam_upstreams(page, base, token, tmp_root):
    """EX1.13 / EX6.12 / EX6.13 / EX4.8 — upstream self-registration."""
    track["page"] = "exam:upstreams"
    icon_path = Path(tmp_root) / "qa-client-brand.png"
    icon_path.write_bytes(PNG_1PX)
    reg = _register_client(base, token, icon_path)
    if not reg.get("ok"):
        check("EX1.13", "#32 上游自注册：客户端上报 clientName/clientIcon 后展示专属品牌名与图标", False,
              json.dumps(reg, ensure_ascii=False)[:400])
        return {}
    page.reload(wait_until="domcontentloaded")
    page.wait_for_selector('.sidebar-foot [data-action="toggle-master"]', timeout=20000)
    open_page(page, "clients")
    page.wait_for_timeout(1200)
    rows = page.evaluate(CLIENT_ROW_JS)
    mine = next((r for r in rows if r["id"] == reg["clientId"]), None)
    others = [r for r in rows if r["id"] != reg["clientId"]]

    check("EX1.13", "#32 上游接入页改动范围：上游自注册上报 clientName/clientIcon 后展示专属品牌名与图标",
          bool(mine) and mine["name"] == "Acme Cursor" and mine["hasImg"] and mine["imgIsDataUrl"],
          json.dumps({"registered": mine, "rows": rows}, ensure_ascii=False)[:900])
    check("EX6.12", "§6 有自注册图标的客户端显示 <img>（data URL），读不到时回退内置 SVG",
          bool(mine) and mine["hasImg"] and mine["imgIsDataUrl"]
          and all((r["hasImg"] and r["imgIsDataUrl"]) or r["hasSvgFallback"] for r in rows),
          json.dumps(rows, ensure_ascii=False)[:800])

    # ── EX6.13 — the /api/state path-leak judgement ───────────────────────────
    # The exam scope is the `clients[]` array of /api/state:
    #   * no `clientIconPath` key anywhere inside a client object;
    #   * no string value inside a client object is a local absolute path
    #     (drive letter `X:\` / `X:/`, UNC `\\server\share`, or a `..` segment).
    # The judgement reads the DECODED object - the previous version re-serialised
    # the payload with json.dumps() and then matched the escaped text, where every
    # backslash had become a double backslash: the regex could never match a real
    # path, so the assertion was vacuously green on every run.
    state_obj = api(base, token, "/api/state")
    audit = audit_state_clients(state_obj)
    selfcheck = ex613_selfcheck()
    out_of_scope = out_of_scope_entries(state_obj)
    check("EX6.13", "§6 /api/state 的 clients[] 中不出现 clientIconPath 字段，且其中任何字符串都不是本机绝对路径"
                    "（盘符 X:\\ / X:/、UNC \\\\、含 `..`）",
          audit.get("ok") is True and audit.get("clientCount", 0) > 0 and selfcheck.get("ok") is True,
          json.dumps({"audit": audit,
                      "selfCheck": {"ok": selfcheck.get("ok"),
                                    "detectedReasons": selfcheck.get("detectedReasons"),
                                    "leakyVerdict": (selfcheck.get("leaky") or {}).get("ok"),
                                    "leakyIconKeyHits": (selfcheck.get("leaky") or {}).get("iconKeyHits"),
                                    "leakyPathHits": (selfcheck.get("leaky") or {}).get("pathHits"),
                                    "cleanVerdict": (selfcheck.get("clean") or {}).get("ok"),
                                    "emptyVerdict": (selfcheck.get("empty") or {}).get("ok"),
                                    "emptyClientCount": (selfcheck.get("empty") or {}).get("clientCount")},
                      "outOfScopeByExam": out_of_scope},
                     ensure_ascii=False)[:1300])
    check("EX6.13s", "EX6.13 判定函数负向自检：构造的泄漏对象（clientIconPath + " + "C:" + "\\Users\\" + "x\\icon.png" + " + UNC + `..`）"
                     "必须判为不通过，构造的干净对象必须判为通过，构造的空 clients[] 必须判为不通过（避免空列表空断言假绿）",
          selfcheck.get("ok") is True,
          json.dumps({"selfCheck": {"ok": selfcheck.get("ok"),
                                    "detectedReasons": selfcheck.get("detectedReasons"),
                                    "leaky": (selfcheck.get("leaky") or {}).get("ok"),
                                    "clean": (selfcheck.get("clean") or {}).get("ok"),
                                    "empty": (selfcheck.get("empty") or {}).get("ok"),
                                    "emptyClientCount": (selfcheck.get("empty") or {}).get("clientCount")}},
                     ensure_ascii=False)[:900])
    note("EX6.INFO2", "考卷口径：dataDir / daemon.bridgeScript / daemon.rulesFile 属设置页『数据目录』"
                      "展示与复制所需，不在 EX6.13 本条范围（如实列出，不隐藏）",
         json.dumps({"outOfScope": out_of_scope,
                     "scannedStrings": audit.get("scannedStrings"),
                     "clientCount": audit.get("clientCount")}, ensure_ascii=False)[:900])

    shots = []
    try:
        if mine:
            snap_el(page, f'.client-row[data-client="{mine["id"]}"] .client-avatar',
                    "ex4-upstream-client-icon.png")
            shots.append("icon")
        if others:
            snap_el(page, f'.client-row[data-client="{others[0]["id"]}"] .client-avatar',
                    "ex4-upstream-client-icon-fallback.png")
            shots.append("fallback")
    except Exception as exc:  # noqa: BLE001
        shots.append(f"error:{exc}"[:160])
    check("EX4.8", "§4 局部特写：上游客户端图标头像（自注册 <img> + 内置 SVG 回退）各 1 张 locator.screenshot",
          "icon" in shots and "fallback" in shots,
          json.dumps({"shots": shots}, ensure_ascii=False)[:500])
    note("EX6.INFO", "上游自注册客户端", json.dumps({"clientId": reg["clientId"]}, ensure_ascii=False))
    return {"rows": rows, "registered": mine}
