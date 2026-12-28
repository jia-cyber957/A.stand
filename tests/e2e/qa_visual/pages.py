"""Browser context helpers + the 8-page sweep."""
from . import config
from .geometry import geometry_issues
from .shots import snap
from .state import track

def new_page(browser, width, height):
    ctx = browser.new_context(viewport={"width": width, "height": height}, device_scale_factor=1)
    page = ctx.new_page()

    def on_console(msg):
        if msg.type == "error":
            track["errors"].append({"page": track["page"], "kind": "console.error", "text": msg.text[:400]})

    def on_response(res):
        if res.status >= 400:
            track["http"].append({"page": track["page"], "status": res.status, "url": res.url[:200]})

    def on_request(req):
        if req.method in ("PUT", "POST") and "/api/pricing" in req.url:
            try:
                track["pricing_puts"].append(req.post_data)
            except Exception:
                track["pricing_puts"].append("")

    page.on("console", on_console)
    page.on("pageerror", lambda e: track["errors"].append({"page": track["page"], "kind": "exception", "text": str(e)[:400]}))
    page.on("response", on_response)
    page.on("request", on_request)
    return ctx, page


def goto_console(page, base, token, query=""):
    page.goto(f"{base}/?uiToken={token}{query}", wait_until="domcontentloaded", timeout=20000)
    page.wait_for_selector('.sidebar-foot [data-action="toggle-master"]', timeout=20000)


def open_page(page, page_id):
    page.click(f'[data-action="nav"][data-page="{page_id}"]')
    page.wait_for_selector(config.PAGE_READY[page_id], timeout=15000)
    page.wait_for_timeout(300)



def sweep_pages(page, tag, take_shots):
    results = {}
    for pid in config.PAGES:
        track["page"] = f"{tag}:{config.PAGE_LABEL[pid]}"
        open_page(page, pid)
        issues, raw, precise = geometry_issues(page)
        errs = [e for e in track["errors"] if e["page"] == track["page"]]
        bad = [h for h in track["http"] if h["page"] == track["page"]]
        results[pid] = {"geom": issues, "raw": raw, "precise": precise, "errors": errs, "http": bad}
        if pid in take_shots:
            results[pid]["shot"] = str(snap(page, f"{tag}-{config.PAGE_LABEL[pid]}.png"))
    return results
