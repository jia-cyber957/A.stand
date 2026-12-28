"""Desensitised copy of the real sample config + a synthetic canary self-check."""
import json
import re
from pathlib import Path

from . import config

SENSITIVE_RE = re.compile(
    r"(token|secret|password|passwd|credential|api[-_]?key|private[-_]?key|access[-_]?key|"
    r"x[-_]?api[-_]?key|authorization|auth|cookie|set[-_]?cookie|session[-_]?id|bearer|signature)",
    re.I)

# Plaintext credential shapes that must never survive into the throwaway copy.
PLAINTEXT_SECRET_RE = re.compile(
    r"(sk-[A-Za-z0-9_\-]{16,}"
    r"|gh[pousr]_[A-Za-z0-9]{20,}"
    r"|xox[baprs]-[A-Za-z0-9\-]{10,}"
    r"|eyJ[A-Za-z0-9_\-]{10,}\.[A-Za-z0-9_\-]{10,}\.[A-Za-z0-9_\-]{10,}"
    r"|(?i:bearer)\s+[A-Za-z0-9._\-]{16,})")


def strip_secrets(obj):
    if isinstance(obj, dict):
        return {k: strip_secrets(v) for k, v in obj.items() if not SENSITIVE_RE.search(k)}
    if isinstance(obj, list):
        return [strip_secrets(x) for x in obj]
    return obj


def collect_secret_values(obj, out=None):
    """Every string that sat under a credential-named key in the source (pre-strip)."""
    if out is None:
        out = set()
    if isinstance(obj, dict):
        for key, value in obj.items():
            if SENSITIVE_RE.search(str(key)):
                for text in _flat_strings(value):
                    if _looks_credential(text):
                        out.add(text)
            else:
                collect_secret_values(value, out)
    elif isinstance(obj, list):
        for item in obj:
            collect_secret_values(item, out)
    return out


def _flat_strings(value):
    if isinstance(value, str):
        yield value
    elif isinstance(value, dict):
        for item in value.values():
            yield from _flat_strings(item)
    elif isinstance(value, list):
        for item in value:
            yield from _flat_strings(item)


def _looks_credential(text):
    """Credential-ish: long, mixed letters + digits, no whitespace (env-var names stay out)."""
    return (len(text) >= 12 and not re.search(r"\s", text)
            and re.search(r"[A-Za-z]", text) is not None and re.search(r"\d", text) is not None)


def scan_copied_secrets(path, secret_values):
    """Second pass over the written copy: residual credential keys + plaintext token shapes."""
    raw = path.read_text(encoding="utf-8")
    hits = []
    for match in PLAINTEXT_SECRET_RE.finditer(raw):
        hits.append({"kind": "pattern", "sample": match.group(0)[:24]})
    for value in sorted(secret_values):
        if value in raw:
            hits.append({"kind": "source-value", "sample": value[:8] + "…"})
    try:
        payload = json.loads(raw)
    except Exception:
        payload = None
    if payload is not None:
        for key_path in _credential_key_paths(payload):
            hits.append({"kind": "residual-key", "sample": key_path})
    return hits


def _credential_key_paths(obj, prefix="", out=None):
    if out is None:
        out = []
    if isinstance(obj, dict):
        for key, value in obj.items():
            path = f"{prefix}.{key}" if prefix else str(key)
            if SENSITIVE_RE.search(str(key)):
                out.append(path)
            _credential_key_paths(value, path, out)
    elif isinstance(obj, list):
        for item in obj:
            _credential_key_paths(item, f"{prefix}[]", out)
    return out


def count_stripped_keys(obj):
    """How many dict keys `strip_secrets` drops (same traversal: no descent into dropped subtrees)."""
    if isinstance(obj, dict):
        total = 0
        for key, value in obj.items():
            if SENSITIVE_RE.search(str(key)):
                total += 1
            else:
                total += count_stripped_keys(value)
        return total
    if isinstance(obj, list):
        return sum(count_stripped_keys(item) for item in obj)
    return 0


def copy_desensitised_real_config(dest):
    if not config.REAL_DATA.is_dir():
        raise RuntimeError(f"real data dir not found: {config.REAL_DATA}")
    copied = []
    leaks = []
    stats = {"strippedKeys": 0, "sourceValues": 0, "patternHits": 0}
    for name in ["settings.json", "extensions.json"]:
        src = config.REAL_DATA / name
        if not src.exists():
            raise RuntimeError(f"missing real sample {src}; set QA_REAL_DATA_DIR")
        try:
            payload = json.loads(src.read_text(encoding="utf-8"))
        except Exception as exc:
            raise RuntimeError(f"unreadable real sample {src}: {exc}") from exc
        secret_values = collect_secret_values(payload)
        stats["strippedKeys"] += count_stripped_keys(payload)
        stats["sourceValues"] += len(secret_values)
        out_path = dest / name
        out_path.write_text(json.dumps(strip_secrets(payload), ensure_ascii=False), encoding="utf-8")
        for hit in scan_copied_secrets(out_path, secret_values):
            leaks.append({"file": name, **hit})
            if hit["kind"] == "pattern":
                stats["patternHits"] += 1
        copied.append(name)
    return copied, leaks, stats


# ------------------------------------------------------------------ desensitise canary
# A real machine sample may legitimately hold zero credential-shaped fields, which makes DATA.2a
# unable to tell "sanitised clean" apart from "nothing to scan" (Oracle finding A). The canary
# below pushes a synthetic payload through the exact same strip + second-pass scan pipeline and
# demands both outcomes: credential keys must be stripped, plaintext shapes must be detected.
# A silently broken scanner or a no-op strip therefore turns the run red instead of green.

CANARY_SENSITIVE_KEYS = ["api-key", "x-api-key", "authorization", "accessToken", "cookie"]
CANARY_PLAINTEXT = {
    "openai": "-".join(["sk", "qacanary0123456789abcdef0123"]),
    "github": "_".join(["ghp", "qacanary0123456789abcdef0123"]),
    "jwt": "eyJqacanaryHeader01.eyJqacanaryPayload02.eyJqacanarySignature03",
    "bearer": "Bearer qacanary0123456789abcdef",
}
CANARY_SOURCE_VALUE_KEYS = ("openai", "github", "jwt")


def canary_payload():
    return {
        "api-key": CANARY_PLAINTEXT["openai"],
        "x-api-key": CANARY_PLAINTEXT["github"],
        "authorization": CANARY_PLAINTEXT["bearer"],
        "accessToken": CANARY_PLAINTEXT["jwt"],
        "cookie": "qacanary-session-0123456789abcdef",
        # Non-credential keys survive strip_secrets, so these plaintext shapes MUST be caught by
        # the second-pass scan instead of silently riding along into the copy. (Key names must
        # avoid every SENSITIVE_RE word — e.g. a key containing "bearer" is itself stripped.)
        "notes": {
            "leakedOpenai": CANARY_PLAINTEXT["openai"],
            "leakedGithub": CANARY_PLAINTEXT["github"],
            "leakedJwt": CANARY_PLAINTEXT["jwt"],
            "leakedHeaderValue": CANARY_PLAINTEXT["bearer"],
        },
        "harmless": "qa canary fixture",
    }


def canary_desensitise_selfcheck(dest):
    """Run strip_secrets + scan_copied_secrets on a payload that must be stripped AND detected."""
    payload = canary_payload()
    stripped = strip_secrets(payload)
    source_values = collect_secret_values(payload)
    path = Path(dest) / "canary-desensitised.json"
    path.write_text(json.dumps(stripped, ensure_ascii=False), encoding="utf-8")
    hits = scan_copied_secrets(path, source_values)
    pattern_hits = [hit for hit in hits if hit["kind"] == "pattern"]
    residual_keys = [hit for hit in hits if hit["kind"] == "residual-key"]
    not_stripped = [key for key in CANARY_SENSITIVE_KEYS if key in stripped]
    missing_values = [name for name in CANARY_SOURCE_VALUE_KEYS
                      if CANARY_PLAINTEXT[name] not in source_values]
    ok = (not not_stripped and not missing_values and not residual_keys
          and len(pattern_hits) >= len(CANARY_PLAINTEXT) and bool(hits))
    return {
        "ok": ok,
        "strippedKeys": [key for key in CANARY_SENSITIVE_KEYS if key not in stripped],
        "sourceValues": len(source_values),
        "patternHits": len(pattern_hits),
        "canaryHits": len(hits),
        "residualKeys": [hit["sample"] for hit in residual_keys],
        "notStripped": not_stripped,
        "missingValues": missing_values,
    }
