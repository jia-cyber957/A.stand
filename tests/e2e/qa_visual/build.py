"""dist build + sha256 lock + workspace hygiene.

A green run is only evidence for the checked-out source when dist was rebuilt from
that source and the workspace stayed clean while the run happened.
"""
import hashlib
import json
import shutil
import subprocess
from pathlib import Path

from . import config
from .state import check

def sha256_file(path):
    path = Path(path)
    return hashlib.sha256(path.read_bytes()).hexdigest() if path.is_file() else ""


def dist_shas():
    return {name: sha256_file(config.ROOT / "dist" / name) for name in config.DIST_ARTIFACTS}


def build_and_lock_dist():
    """Rebuild dist from this worktree's source, then lock every artifact sha for the whole run.

    Without this the suite only proves "whatever dist happened to be on disk", which cannot be
    used as acceptance evidence for the checked-out source.
    """
    node_exe = shutil.which("node") or "node"
    try:
        proc = subprocess.run([node_exe, str(config.ROOT / "scripts" / "build.mjs")], cwd=str(config.ROOT),
                              capture_output=True, text=True, encoding="utf-8", errors="replace",
                              timeout=config.BUILD_TIMEOUT_S)
        out = ((proc.stdout or "") + (proc.stderr or ""))[-600:]
        built = proc.returncode == 0
    except subprocess.TimeoutExpired:
        out = f"node scripts/build.mjs timed out after {config.BUILD_TIMEOUT_S}s"
        built = False
    shas = dist_shas()
    DAEMON_SHA = shas["daemon.mjs"]
    BUILD_SHA = shas["desktop.html"][:16]
    missing = [name for name, sha in shas.items() if not sha]
    dirty, dirty_err = workspace_dirty_paths()
    dirty_outside = [path for path in (dirty or []) if path not in WORKTREE_CLEAN_ALLOWLIST]
    check("BUILD.1", "运行前执行 node scripts/build.mjs 并锁定 dist 产物 sha256（产物齐全且非空）+ 工作区洁净",
          built and not missing and dirty is not None and not dirty_outside,
          json.dumps({"built": built, "missing": missing, "dirtyOutsideAllowlist": dirty_outside,
                      "workspaceDirty": dirty, "allowlist": sorted(WORKTREE_CLEAN_ALLOWLIST),
                      "allowlistNote": "docs/PRODUCT.md 为用户暂存改动，白名单放行",
                      "gitStatusError": dirty_err, "sha256": shas, "log": out},
                     ensure_ascii=False)[:1350])
    return shas


def dist_drift(locked):
    now = dist_shas()
    return {name: {"locked": locked.get(name, "")[:16], "now": now[name][:16]}
            for name in config.DIST_ARTIFACTS if locked.get(name) != now[name]}


# Workspace hygiene: a green run is only evidence for the checked-out source when the tree is
# clean, otherwise `gitSha` (HEAD) describes a commit the run never actually exercised.
# `docs/PRODUCT.md` is a user-staged change kept out of this ticket, so it is whitelisted.
WORKTREE_CLEAN_ALLOWLIST = {"docs/PRODUCT.md"}


def workspace_dirty_paths():
    """`git status --porcelain` paths; returns (None, reason) when git itself cannot answer."""
    try:
        proc = subprocess.run(["git", "-C", str(config.ROOT), "status", "--porcelain"],
                              capture_output=True, text=True, encoding="utf-8", errors="replace",
                              timeout=30)
    except Exception as exc:  # noqa: BLE001
        return None, f"git status failed: {exc}"
    if proc.returncode != 0:
        return None, (proc.stderr or "").strip()[:300]
    dirty = []
    for line in (proc.stdout or "").splitlines():
        if not line.strip():
            continue
        entry = line[3:] if len(line) > 3 else line
        dirty.append(entry.split(" -> ")[-1].strip().strip('"'))
    return dirty, ""
