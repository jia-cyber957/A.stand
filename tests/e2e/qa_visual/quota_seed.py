"""Quota fixture seeding (4 display modes) + polling helpers."""
import time

from . import config
from .fixtures import api


def seed_quotas(base, token):
    for model in config.QUOTA_MODELS:
        api(base, token, "/api/models", "POST", {**model, "mode": "cli"})
    by = {m["engine"]: m["id"] for m in config.QUOTA_MODELS}
    # Pool-A #50 default-deny: agy/grok are not verified read-only engines, so the
    # Oracle (白泽) queue may only hold a verified engine (codex here; opencode
    # deliberately stays out of the queue so its signed-in/no-quota provider
    # zone assertions keep measuring the un-queued card). The Hephaestus
    # (祝融, writer) queue keeps the original mixed seed unchanged.
    api(base, token, "/api/settings", "POST", {"roles": {
        "oracle": {"queue": [by["codex"]]},
        "hephaestus": {"queue": [by["agy"], by["grok"], by["amp"], by["codex"]]},
    }})
    for provider in ["agy", "grok", "amp", "copilot"]:
        api(base, token, "/api/quotas/refresh", "POST",
            {"provider": provider, "profileId": "default", "region": "default", "force": True})


def quota_modes(base, token):
    out = {}
    for item in api(base, token, "/api/quotas").get("items") or []:
        eid = item.get("engineId")
        if not eid or (item.get("profileId") and item["profileId"] != "default"):
            continue
        out.setdefault(eid, item.get("displayMode") or "")
    return out


def wait_quota_modes(base, token, want, tries=60):
    last = {}
    for _ in range(tries):
        last = quota_modes(base, token)
        if all(last.get(k) == v for k, v in want.items()):
            break
        time.sleep(0.25)
    return last

