"""Screenshot manifest, prototype capture and the local 2-column contact sheet."""
import base64
from pathlib import Path

from . import config
from .state import register_shot

def snap(page, name):
    path = register_shot(config.OUT_DIR / name)
    page.screenshot(path=str(path))
    return path


def snap_el(page, selector, name):
    path = register_shot(config.OUT_DIR / name)
    page.locator(selector).first.screenshot(path=str(path))
    return path


def resolve_prototype(html_name):
    """Resolve a prototype file: exact path first, then the per-zone index, then a name search.

    A missing prototype must be loud (the caller turns the exception into a FAIL), never a
    silently skipped zone.
    """
    direct = config.PROTO_DIR / html_name
    if direct.is_file():
        return direct
    matches = sorted(config.PROTO_DIR.rglob(Path(html_name).name))
    if matches:
        return matches[0]
    raise FileNotFoundError(
        f"prototype not found: {html_name} (index: {sorted(config.PROTO_FILES.values())}, root: {config.PROTO_DIR})")


_UA = ("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
       "(KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36")


def _tw_cache_path(url):
    import hashlib
    return config.TW_CACHE_DIR / (hashlib.sha1(url.encode("utf-8")).hexdigest() + ".js")


def _prewarm_tailwind():
    """Cache the Tailwind Play CDN scripts on disk and return {url: body}.

    Only third-party CDN assets are cached. Nothing of our own backend is touched here.
    """
    import urllib.request
    bodies = {}
    for url in config.TW_CDN_URLS:
        path = _tw_cache_path(url)
        body = None
        try:
            if path.is_file() and path.stat().st_size > 10000:
                body = path.read_bytes()
        except OSError:
            body = None
        if body is None:
            try:
                req = urllib.request.Request(url, headers={"User-Agent": _UA})
                with urllib.request.urlopen(req, timeout=90) as resp:
                    body = resp.read()
            except Exception:
                body = None
            if body and len(body) > 10000:
                try:
                    config.TW_CACHE_DIR.mkdir(parents=True, exist_ok=True)
                    path.write_bytes(body)
                except OSError:
                    pass
        if body:
            bodies[url] = body
    return bodies


def shoot_prototype(browser, html_name, out_name, width, height):
    ctx = browser.new_context(viewport={"width": width, "height": height}, device_scale_factor=1)
    page = ctx.new_page()
    tailwind = _prewarm_tailwind()

    def _route(route):
        url = route.request.url
        if config.TW_CDN_HOST in url:
            body = tailwind.get(url)
            if body:
                route.fulfill(status=200, content_type="application/javascript", body=body)
            else:
                route.continue_()
            return
        if "fonts.googleapis.com" in url or "fonts.gstatic.com" in url:
            route.abort()
            return
        route.continue_()

    try:
        page.route("**/*", _route)
        proto_path = resolve_prototype(html_name)
        page.goto(proto_path.as_uri(), wait_until="load", timeout=25000)
        # A self-contained prototype (no Tailwind CDN script, e.g. 02-roles/roles.html) needs no
        # CDN readiness at all; requiring window.tailwind there would fail structurally.
        needs_cdn = config.TW_CDN_HOST in proto_path.read_text(encoding="utf-8", errors="ignore")
        ready = True
        if needs_cdn:
            try:
                page.wait_for_function("() => typeof window.tailwind !== 'undefined'", timeout=15000)
            except Exception:
                ready = False
        page.wait_for_timeout(800)
        path = register_shot(config.OUT_DIR / out_name)
        page.screenshot(path=str(path))
        return path, ready
    finally:
        ctx.close()


def contact_sheet(browser, pairs, out_name, title):
    def uri(p):
        p = Path(p)
        return "data:image/png;base64," + base64.b64encode(p.read_bytes()).decode() if p.exists() else ""

    def esc(s):
        return str(s or "").replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;").replace('"', "&quot;")

    rows = []
    for pair in pairs:
        left = f'<img src="{uri(pair.get("proto"))}"/>' if pair.get("proto") else '<div class="miss">缺原型图</div>'
        right = f'<img src="{uri(pair.get("real"))}"/>' if pair.get("real") else '<div class="miss">缺 Chrome 实际渲染图</div>'
        rows.append(f'''<section class="row"><div class="title">{esc(pair["label"])}</div><div class="cols">
          <figure><figcaption>{esc(pair.get("left", "原型基准"))}</figcaption>{left}</figure>
          <figure><figcaption>{esc(pair.get("right", "Chrome 实际渲染"))}</figcaption>{right}</figure></div></section>''')
    html = f'''<!doctype html><html><head><meta charset="utf-8"><style>
      body{{margin:0;padding:24px;background:#111318;color:#e5e7eb;font-family:system-ui,sans-serif}}
      h1{{font-size:18px;margin:0 0 18px}}
      .row{{margin-bottom:28px;border:1px solid #2a2e38;border-radius:10px;padding:16px;background:#181b22}}
      .title{{font-size:16px;font-weight:600;margin-bottom:12px}}
      .cols{{display:grid;grid-template-columns:1fr 1fr;gap:16px}}
      figure{{margin:0}} figcaption{{font-size:12px;color:#9ca3af;margin-bottom:6px}}
      img{{width:100%;height:auto;border:1px solid #2f3440;border-radius:6px;display:block}}
      .miss{{padding:48px;text-align:center;border:1px dashed #ef4444;color:#fca5a5;border-radius:6px}}
    </style></head><body><h1>{esc(title)}</h1>{''.join(rows)}</body></html>'''
    ctx = browser.new_context(viewport={"width": 1440, "height": 900}, device_scale_factor=1)
    page = ctx.new_page()
    try:
        page.set_content(html, wait_until="load")
        path = register_shot(config.OUT_DIR / out_name)
        page.screenshot(path=str(path), full_page=True)
        return path
    finally:
        ctx.close()
