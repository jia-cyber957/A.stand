"""Local-only packaged Edge checks. Use synthetic data; no real credentials or accounts."""
from pathlib import Path
import runpy,sys,json,shutil
from playwright.sync_api import sync_playwright,expect
sys.argv[1:]=["dev" if "--dev" in sys.argv else "packaged"]
prior_evidence=(Path(__file__).resolve().parents[1]/"evidence").exists()
qa=runpy.run_path(str(Path(__file__).with_name("qa-gateway.py")))
g=qa["start"].__globals__
if not prior_evidence and not any(g["out"].iterdir()):g["out"].rmdir()
g['out']=g["root"]/".tmp-shots"/"strategy-r15"
g['out'].mkdir(parents=True,exist_ok=True)
def report(page, width, count, more=False):
    page.set_viewport_size({"width":width,"height":830})
    page.wait_for_timeout(275)
    result=page.evaluate("""() => {
      const line=document.querySelector('.strategy-line'), row=line.getBoundingClientRect();
      const group=[...line.children], b=group.map(x=>x.getBoundingClientRect());
      const theme=document.documentElement.dataset.theme;
      const body=document.querySelector('.content'), bar=document.querySelector('.routing-strip');
      return {theme, width:row.width,left:b[0].left-row.left,right:row.right-b.at(-1).right,
         w:b.map(i=>Math.round(i.width*100)/100), pills:line.querySelectorAll(':scope > .strategy-pill').length,
         active:line.querySelectorAll(':scope > [aria-pressed=true]').length,
         clean:line.scrollWidth<=line.clientWidth+1 && body.scrollWidth<=body.clientWidth+1 &&
               b.every((r,i)=>r.width>0&&r.left>=row.left-1&&r.right<=row.right+1&&
               (i===0||r.top>b[i-1].bottom||r.left>=b[i-1].right))&&
               group.slice(0,3).every(el=>el.scrollWidth<=el.clientWidth+1)&&
               bar.getBoundingClientRect().top>row.bottom};
    }""")
    print(width,count,result,flush=True)
    assert result["pills"]==count and result["active"]==1 and result["clean"]
    if count==3 and not more:
        assert abs(result["left"]-result["right"])<1
        assert max(result["w"])-min(result["w"])<.1 and max(result["w"])<=240
        if width>=1280:assert result["left"]>100
        if width<=930:assert max(result["w"])<240
        page.locator(".strategy-card").screenshot(path=str(g['out']/f"strategy-{width}-{result['theme']}.png"))
def verify_sort_and_limit(page):
    page.set_viewport_size({"width":1280,"height":830})
    ids=lambda:[s["id"] for s in qa["get"]()["settings"]["smartStrategies"]]
    def ctrl(sel):return page.locator('[data-action=strategy-'+sel+']')
    pop=page.locator(".strategy-popover")
    line=page.locator(".strategy-line")
    def pill(key):return line.locator('.strategy-pill[data-strategy="'+key+'"]')
    def assert_bar(order, selected):
        page.locator('.strategy-pill[aria-pressed=true]:enabled[data-strategy="'+selected+'"]').wait_for(state="attached")
        assert order==ids()==[s["id"] for s in json.loads((g["data"]/"settings.json").read_text(encoding="utf-8"))["smartStrategies"]]
        assert line.locator(':scope > .strategy-pill').evaluate_all("ns=>ns.map(n=>n.dataset.strategy)")==order[:5]
        assert line.locator('.strategy-popover .strategy-pill').evaluate_all("ns=>ns.map(n=>n.dataset.strategy)")==order[5:]
        assert ctrl("more").get_attribute("aria-pressed")==str(selected in order[5:]).lower()
        assert qa["get"]()["settings"]["activeStrategyId"]==selected
    if page.locator("html").get_attribute("data-theme")=="dark":
        page.locator("[data-action=cycle-theme]").click()
    order=ids()
    for idx in [6,0,4,7,8,2]:
        if idx>=5:ctrl("more").click()
        pill(order[idx]).click()
        assert_bar(order,order[idx])
    assert ctrl("more").inner_text().strip()=="更多 (4) ▾"
    page.screenshot(path=str(g['out']/'after-roles.png'))
    selected=order[2]
    def drag(src,dest,cancel=False,auto=False):
        source,target=pill(order[src]),pill(order[dest])
        if pop.is_visible():page.keyboard.press('Escape')
        if src>=5 or (dest>=5 and not auto):ctrl('more').click()
        source.hover()
        grip=source.locator('.strategy-grip')
        assert grip.evaluate("e=>getComputedStyle(e).opacity")== "1"
        def point(loc):
            box=loc.bounding_box()
            return box["x"]+box["width"]/2,box["y"]+box["height"]/2
        page.mouse.move(*point(grip))
        page.mouse.down()
        if auto:
            page.mouse.move(*point(ctrl('more')),steps=9)
            pop.wait_for()
        page.mouse.move(*point(target),steps=12)
        page.locator('.strategy-ghost').wait_for()
        if cancel:page.keyboard.press("Escape")
        if cancel:
            page.mouse.up()
            page.wait_for_timeout(175)
        else:
            with page.expect_response(lambda r: r.request.method=="POST" and r.url.endswith('/api/settings')) as response:
                page.mouse.up()
            assert response.value.ok
            order.insert(dest,order.pop(src))
        assert_bar(order,selected)
        page.reload(wait_until="domcontentloaded")
        assert_bar(order,selected)
    drag(1,3,True)
    for src,dest in [(2,0),(0,4),(8,6),(5,8),(7,1)]:drag(src,dest)
    drag(1,8,auto=True)
    ctrl('more').click()
    pop.wait_for()
    page.screenshot(path=str(g['out']/'after-more.png'),animations="disabled")
    page.keyboard.press("Escape")
    page.locator('.strategy-head [data-action=strategy-edit]').click()
    limit=page.locator('#strategy-custom-limit')
    toggle=ctrl('concurrency-toggle')
    save=ctrl('save')
    def active_limit():
        return next(item for item in qa["get"]()["settings"]["smartStrategies"] if item["id"]==selected)
    if toggle.get_attribute("aria-checked")=="true":toggle.click()
    expect(limit).to_be_disabled()
    assert ctrl('concurrency').evaluate_all('items=>items.every(e=>e.disabled)')
    toggle.click()
    for invalid in ["0","-4","2.5","4e1","9007199254740992",""]:
        limit.fill(invalid)
        save.click()
        page.locator('.strategy-error').wait_for()
        assert "正整数" in page.locator('.strategy-error').inner_text()
    limit.fill("12")
    assert page.locator("[data-limit-hint]").inner_text().find("12")>=0
    assert page.locator(".strategy-modal-body").evaluate("e=>e.scrollWidth<=e.clientWidth+1")
    page.screenshot(path=str(g['out']/'after-modal.png'),animations="disabled")
    save.click()
    page.locator('.strategy-modal').wait_for(state='detached')
    assert active_limit()["maxConcurrencyPerCli"]==12
    page.reload(wait_until="domcontentloaded")
    page.locator('.strategy-head [data-action=strategy-edit]').click()
    expect(limit).to_have_value("12")
    ctrl('concurrency').nth(1).click()
    expect(limit).to_have_value("")
    save.click()
    page.locator('.strategy-modal').wait_for(state='detached')
    assert active_limit()["maxConcurrencyPerCli"]==2
    print("PASS 9 slots, switch/persist, grip, Escape, reorder both ways, auto-open, invalid limits, custom and preset reload")


def verify_deletion(page):
    def ctrl(key):return page.locator('[data-action=strategy-'+key+']')
    line=page.locator(".strategy-line")
    editor=page.locator(".strategy-modal")
    confirm=page.get_by_role("alertdialog")
    def state():return qa["get"]()["settings"]
    def bar(order, selected):
        expect(line.locator(':scope > .strategy-pill')).to_have_count(min(5,len(order)))
        assert line.locator(':scope > .strategy-pill').evaluate_all("ns=>ns.map(n=>n.dataset.strategy)")==order[:5]
        if len(order)>5:
            expect(ctrl("more")).to_have_text("更多 ("+str(len(order)-5)+") ▾")
            ctrl("more").click()
            assert line.locator('.strategy-popover .strategy-pill').evaluate_all("ns=>ns.map(n=>n.dataset.strategy)")==order[5:]
            assert ctrl("more").get_attribute("aria-pressed")==str(selected in order[5:]).lower()
            page.keyboard.press("Escape")
            expect(page.locator(".strategy-popover")).to_be_hidden()
        else:expect(ctrl("more")).to_have_count(0)
        settings=state()
        assert settings["activeStrategyId"]==selected
        assert [row["id"] for row in settings["smartStrategies"]]==order
        persisted=json.loads((g["data"]/"settings.json").read_text(encoding="utf-8"))
        assert [row["id"] for row in persisted["smartStrategies"]]==order
        assert persisted["activeStrategyId"]==selected
    def edit(key):
        page.locator('.strategy-head [data-action=strategy-edit]').click()
        page.locator("#strategy-edit-select").select_option(key)
        expect(page.locator("#strategy-edit-select")).to_have_value(key)
    builtins=["max_quality","balanced","free_first"]
    for key in builtins:
        edit(key)
        expect(ctrl("delete")).to_have_count(0)
        expect(ctrl("restore")).to_be_enabled()
        page.keyboard.press("Escape")
    page.locator('.strategy-head [data-action=strategy-new]').click()
    expect(ctrl("delete")).to_have_count(0)
    page.keyboard.press("Escape")
    def reject_builtin(key):
        return page.evaluate("""async id=>{
          const r=await fetch('/api/settings',{method:'POST',headers:{'Content-Type':'application/json','X-Astand-UI-Token':sessionStorage.getItem('astand_ui_token')},
            body:JSON.stringify({strategy:{op:'delete',id,builtin:false}}),signal:AbortSignal.timeout(5000)});
          return r.status;
        }""",key)
    before=state()
    assert all(reject_builtin(key)==400 for key in builtins)
    assert before==state()
    order=[row["id"] for row in before["smartStrategies"]]
    active=next(key for key in order[5:] if key not in builtins)
    inactive=next(key for key in order[:5] if key not in builtins)
    ctrl("more").click()
    line.locator(".strategy-pill[data-strategy='"+active+"']").click()
    bar(order,active)
    edit(inactive)
    draft=page.locator("#strategy-description")
    draft.fill("取消后保留这段未保存草稿")
    expect(ctrl("delete")).to_have_text("删除策略")
    assert ctrl("delete").evaluate("e=>e.classList.contains('danger')&&e.parentNode.firstElementChild===e")
    screenshot=g["out"]/"delete-before-editor.png"
    if not screenshot.exists():editor.screenshot(path=str(screenshot),animations="disabled")
    snapshot=(g["data"]/"settings.json").read_bytes()
    ctrl("delete").click()
    expect(confirm).to_be_visible()
    expect(confirm).to_contain_text(next(row["name"] for row in before["smartStrategies"] if row["id"]==inactive))
    expect(confirm).to_contain_text("不可撤销")
    cancel=confirm.locator("[data-delete-cancel]")
    expect(cancel).to_be_focused()
    confirm.screenshot(path=str(g["out"]/"delete-after-confirmation.png"),animations="disabled")
    cancel.click()
    expect(editor).to_be_visible()
    expect(draft).to_have_value("取消后保留这段未保存草稿")
    assert snapshot==(g["data"]/"settings.json").read_bytes()
    ctrl("delete").click()
    expect(confirm).to_be_visible()
    page.keyboard.press("Escape")
    expect(confirm).to_have_count(0)
    expect(editor).to_have_count(0)
    assert snapshot==(g["data"]/"settings.json").read_bytes()
    edit(inactive)
    page.screenshot(path=str(g["out"]/"delete-after-editor.png"),animations="disabled")
    ctrl("delete").click()
    with page.expect_response(lambda r: r.request.method=="POST" and r.url.endswith('/api/settings')) as response:
        ctrl("delete-confirm").click()
    assert response.value.ok
    expect(confirm).to_have_count(0)
    order.remove(inactive)
    bar(order,active)
    page.reload(wait_until="domcontentloaded")
    page.locator('.strategy-line').wait_for()
    bar(order,active)
    edit(active)
    ctrl("delete").click()
    expect(confirm).to_contain_text("均衡主力")
    ctrl("delete-confirm").click()
    expect(confirm).to_have_count(0)
    order.remove(active)
    bar(order,"balanced")
    for key in [key for key in order if key not in builtins][:-2]:
        edit(key)
        ctrl("delete").click()
        ctrl("delete-confirm").click()
        expect(confirm).to_have_count(0)
        order.remove(key)
    page.reload(wait_until="domcontentloaded")
    page.locator('.strategy-line').wait_for()
    bar(order,"balanced")
    page.screenshot(path=str(g["out"]/"delete-after-five.png"),animations="disabled")
    print("PASS built-ins UI+REST protected, cancel/Escape preserve disk, inactive and active deletes, refilled slots and More removed at five, reload")

def verify_status(page):
    # Only synthetic credentials created by the throwaway daemon; never return them to Python.
    result=page.evaluate(r"""async () => {
      const ui={'Content-Type':'application/json','X-Astand-UI-Token':sessionStorage.getItem('astand_ui_token')};
      const created=await fetch('/api/clients',{method:'POST',headers:ui,body:JSON.stringify({label:'Local UI QA'})});
      if(created.status!==201) throw Error("test client creation "+created.status);
      const {client,token}=await created.json();
      const edit=await fetch('/api/clients/'+client.id,{method:'PATCH',headers:ui,body:JSON.stringify({leadTier:'normal'})});
      if(!edit.ok) throw Error("test client edit "+edit.status);
      const headers={'Content-Type':'application/json',Accept:'application/json, text/event-stream',Authorization:'Bearer '+token};
      const post=async params=>{
        const r=await fetch('/mcp',{method:'POST',headers,body:JSON.stringify({jsonrpc:'2.0',...params}),signal:AbortSignal.timeout(6500)});
        if(!r.ok) throw Error(params.method+" "+r.status);
        const key=r.headers.get('mcp-session-id');
        if(key)headers['Mcp-Session-Id']=key;
        const body=await r.text();
        if(!body)return null;
        const packet=body.split(/\r?\n/).find(line=>line.startsWith('data:'));
        return JSON.parse(packet?packet.slice(5):body).result;
      };
      const init=await post({id:1,method:'initialize',params:{protocolVersion:'2025-06-18',capabilities:{},clientInfo:{name:'Edge QA',version:'1'}}});
      headers['MCP-Protocol-Version']=init.protocolVersion;
      await post({method:'notifications/initialized'});
      const response=await post({id:2,method:'tools/call',params:{name:'agent_relay_session',arguments:{action:'status'}}});
      const text=response.content[0].text, value=JSON.parse(text);
      return {count:value.sessionCount,visible:value.sessions.length,tier:value.strategySync.leadTier,
        intact:['roles','limits','activeJobs','interruptedJobs','wakeMode'].every(k=>Object.hasOwn(value,k)),
        compact:!text.includes('unused-private-detail')&&!text.includes('精简策略骨架的反面')};
    }""")
    assert result==dict(count=12,visible=5,tier="normal",intact=True,compact=True),result
    print("PASS Edge MCP normal, 12 sessions -> 5 summaries + full count, live fields preserved")

def run():
    qa["seed"]()
    records={f'local-{i}':dict(sessionId=f'local-{i}',role='oracle',slot='default',
             updatedAt=f'2026-12-{i+1:02}T12:00:00Z',history='unused-private-detail') for i in range(12)}
    (g['data']/'sessions.json').write_text(json.dumps(dict(records=records)),encoding='utf-8')
    qa["start"]()
    errors=[]
    with sync_playwright() as p:
        b=p.chromium.launch(channel="msedge",headless=True,args=["--disable-background-networking","--disable-sync","--disable-extensions"])
        try:
            page=b.new_page(viewport={"width":1440,"height":850},locale="zh-CN",service_workers="block")
            page.on("pageerror",lambda e:errors.append(e.name))
            page.route("**/*",lambda r:r.continue_() if r.request.url.startswith(g["base"]+"/") else r.abort())
            page.set_default_timeout(4800)
            page.goto(g["base"]+"/?uiToken="+g["headers"]["X-Astand-UI-Token"],wait_until="domcontentloaded")
            page.locator(".strategy-line").wait_for()
            for theme in ["light","dark"]:
                if theme=="dark": page.locator("[data-action=cycle-theme]").click()
                page.locator(f'html[data-theme={theme}]').wait_for()
                for width in [1920,1280,930,735]:report(page,width,3)
            page.evaluate("""()=>{window.kept=[document.querySelector('.content-inner'),document.querySelector('.routing-strip'),
                document.querySelector('.strategy-card'),document.querySelector('.role-card')];window.animationCount=0;
                document.addEventListener('animationstart',e=>{if(e.animationName==='rise-in')animationCount++})}""")
            def pick(id,keyboard=False):
                btn=page.locator(".strategy-line > [data-strategy="+id+"]")
                if keyboard:
                    btn.focus()
                    page.keyboard.press("Enter")
                else:btn.click()
                page.locator('.strategy-line > [data-strategy='+id+'][aria-pressed=true]:enabled').wait_for()
                assert qa['get']()['settings']['activeStrategyId']==id
                assert json.loads((g['data']/'settings.json').read_text(encoding='utf-8'))['activeStrategyId']==id
                assert page.evaluate("kept.every(e=>e.isConnected)&&!animationCount")
            pick("free_first",True);pick("max_quality");pick("balanced");pick("free_first")
            print("PASS keyboard+click, disk active strategy, 0 remount/entrance",flush=True)
            page.reload(wait_until="domcontentloaded")
            page.locator('.strategy-line > [data-strategy=free_first][aria-pressed=true]').wait_for()
            for idx in range(6):
                result=page.evaluate("""async i=>{
                    const r=await fetch('/api/settings',{method:'POST',headers:{'Content-Type':'application/json','X-Astand-UI-Token':sessionStorage.getItem('astand_ui_token')},
                    body:JSON.stringify({strategy:{op:'create',name:'自定义 '+i+' · 仅在测试环境中存在',description:'示例',prompt:'test'}})});
                    return r.status;
                }""",idx)
                assert result==200,result
                page.reload(wait_until="domcontentloaded")
                page.locator('.strategy-line').wait_for()
                if idx<2:report(page,735,4+idx)
            for width in [1280,735,560]:
                report(page,width,5,True)
                more=page.locator('[data-action=strategy-more]')
                more.click()
                pop=page.locator('.strategy-popover')
                pop.wait_for()
                box=pop.bounding_box(); frame=page.locator('.content').bounding_box()
                assert box["x"]>=frame["x"] and box["x"]+box["width"]<=width
                if width==735:page.screenshot(path=str(g["out"]/"strategy-more-735.png"))
                page.keyboard.press("Escape")
                pop.wait_for(state="hidden")
            verify_sort_and_limit(page)
            verify_status(page)
            verify_deletion(page)
            assert not errors,errors
            print("PASS persisted selection, 4/5 customs, >5 overflow, no JS errors")
        finally:b.close()
try:run()
finally:
    if 'proc' in g:qa['end']()
    assert g["home"].name.startswith('astand-gateway-page-')
    shutil.rmtree(g["home"])
