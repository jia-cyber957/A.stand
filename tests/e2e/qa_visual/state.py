"""Mutable run state shared by every zone module (ledger, failures, shot manifest)."""
from pathlib import Path

ledger = []
failures = []
track = {"page": "boot", "errors": [], "http": [], "pricing_puts": []}
tmp_root = None
daemons = []
SHOTS = []
# geom_probe hits that were proven to be false positives (recorded with the evidence).
EXEMPTED = []


def check(cid, title, ok, detail=""):
    line = f"{cid} {title}" + (f" \u2014 {detail}" if detail else "")
    ledger.append({"id": cid, "title": title, "ok": bool(ok), "detail": str(detail)[:1400]})
    if ok:
        print(f"PASS {line}")
    else:
        failures.append(line)
        print(f"FAIL {line}")
    return bool(ok)


def note(cid, title, detail):
    ledger.append({"id": cid, "title": title, "ok": True, "detail": str(detail)[:1400], "info": True})
    print(f"INFO {cid} {title} \u2014 {detail}")


def register_shot(path):
    p = Path(path)
    SHOTS.append(str(p))
    return p


def add_exempt(key):
    if key not in EXEMPTED:
        EXEMPTED.append(key)
