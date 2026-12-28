"""Packaged HTML + real local daemon, synthetic HOME, CLI detection fixtures only."""
import importlib.util, json, pathlib, shutil, os, sys, time
from playwright.sync_api import sync_playwright
P=pathlib.Path
spec=importlib.util.spec_from_file_location("qa",P(__file__).with_name("qa-gateway.py"))
qa=importlib.util.module_from_spec(spec)
spec.loader.exec_module(qa)
F="cli:codebuddy:deepseek-v4.1-flash"
M="cli:minimax:m3.1"
def seed():
  fake=qa.home/'bin'
  fake.mkdir()
  for exe in ('codebuddy','mcode'):
    (fake/(exe+'.cmd')).write_text('@echo off\nif "%~1"=="--version" echo 1.2.3\nexit /b 0\n',encoding='ascii')
  for area in ('cn','en'):
    f=qa.home/'.minimax'/'auth'/'prod'/area/'mcode-public'/'auth.json'
    f.parent.mkdir(parents=True)
    f.write_text('{}',encoding='utf8')
  profiles=[dict(id='default',label='主',enabled=True,isDefault=True),dict(id='profile-a',label='备1',enabled=True),dict(id='profile-b',label='备2',enabled=True)]
  rows=[dict(id=mid,name=mid.split(':')[2],modelName=mid.split(':')[2],engine=mid.split(':')[1],mode='cli') for mid in [F,M,F+'-other']]
  cfg=dict(enabled=False,lang='zh',models=rows,cliAccountProfiles={'codebuddy':profiles,'minimax':profiles[:1]},
     roles={'oracle':dict(queue=[]),'hephaestus':dict(queue=[])})
  (qa.data/'settings.json').write_text(json.dumps(cfg),encoding='utf8')
def run():
  seed()
  qa.start()
  errors=[]
  with sync_playwright() as pw:
    b=pw.chromium.launch(channel='msedge',headless=True,args=['--disable-background-networking','--disable-sync'])
    p=qa.page=b.new_page(viewport={'width':1280,'height':872},locale='zh-CN')
    p.set_default_timeout(6000)
    p.route('**/*',lambda r:r.continue_() if r.request.url.startswith(qa.base+'/') else r.abort())
    p.on('pageerror',lambda ex:errors.append(str(ex)[:120]))
    p.on('response',lambda r:errors.append((r.status,r.url.split('?')[0].split('/')[-1])) if r.status>=400 else None)
    qa.roles()
    def state(role='oracle'):return qa.get()['settings']['roles'][role]
    def click(s):p.locator(s).first.click();p.wait_for_timeout(410)
    def pick(mid,profile,zone="",query=True):
      click('.add-slot-btn[data-role=oracle]')
      if query:
        p.locator('[data-ui=picker-search]').fill(mid.split(':')[2])
        p.wait_for_timeout(220)
      else:click('[data-action=picker-select-engine][data-engine="'+mid.split(':')[1]+'"]')
      box=p.locator('.model-picker').bounding_box()
      assert box['x']>=-1 and box['x']+box['width']<=p.viewport_size['width']+1,box
      print('choices',p.locator('.picker-item').evaluate_all('(els)=>els.map(e=>[e.dataset.model,e.dataset.profile,e.dataset.region])')[:9],flush=True)
      click('.picker-item[data-model="'+mid+'"][data-profile="'+profile+'"][data-region="'+zone+'"]')
      assert not p.locator('.model-picker').count()
      assert not errors,errors
    print('installed',[(i,o.get('installed')) for i,o in qa.get()['engines'].items() if i in ('codebuddy','minimax')],flush=True)
    pick(F,"default",query=False)
    pick(F,"profile-a")
    print("twins",state(),flush=True)
    assert len(state()['queue'])==2
    a,bk=state()['queue']
    assert (a,bk)==('slot:default:-:'+F,'slot:profile-a:-:'+F)
    click('.queue-tier[data-role=oracle][data-model="'+bk+'"]')
    assert state()['queueTiers'][a]!=state()['queueTiers'][bk]
    pick(F,"profile-a")
    assert len(state()['queue'])==2
    pick(M,"default","cn",False);pick(M,"default","en")
    assert len(state()['queue'])==4
    before=state()
    click('[data-action=sync-role-queue][data-role=oracle]')
    assert state('hephaestus')['queue']==before['queue']
    p.wait_for_timeout(1100)
    qa.shot("account-main")
    qa.roles()
    assert state()==before
    assert p.locator('.sidebar-quota-cell').count()==4,p.locator('.sidebar-quota-cell').count()
    for w in [1280,930,735]:
      p.set_viewport_size(dict(width=w,height=850))
      if w==930:click('[data-action=cycle-theme]')
      click('[data-action=open-picker][data-role=oracle][data-index="1"]')
      p.locator('[data-ui=picker-search]').fill('deepseek')
      p.wait_for_timeout(280)
      assert p.locator('.picker-item.selected').count()==1
      assert p.locator('.picker-item.selected').get_attribute('data-profile')=='profile-a'
      box=p.locator('.model-picker').bounding_box()
      assert box['x']>=-1 and box['x']+box['width']<=w+1 and box['y']+box['height']<=851,box
      assert p.evaluate('document.documentElement.scrollWidth<=window.innerWidth')
      qa.shot("selector-"+str(w))
      p.keyboard.press('Escape')
      p.wait_for_timeout(200)
      assert not p.locator('.model-picker').count()
    p.set_viewport_size(dict(width=1280,height=872))
    p.wait_for_timeout(320)
    assert p.locator('.sidebar-quota-cell').count()==4
    click('.chip-btn[data-action=remove-model][data-role=oracle][data-model="'+a+'"]')
    assert state()['queue'][0]==bk and state()['queueTiers'][bk]==before['queueTiers'][bk]
    assert state('hephaestus')['queue']==before['queue']
    click('[data-action=sync-role-queue][data-role=oracle]')
    assert state('hephaestus')['queue']==state()['queue']
    p.wait_for_timeout(1200)
    assert p.locator('.sidebar-quota-cell').count()==3,p.locator('.sidebar-quota-cell').count()
    click('[data-action=sync-role-queue][data-role=hephaestus]')
    assert not errors,errors
    b.close()
    print("PASS: same model / 2 accounts, CN and Global, search and browse, distinct tier, duplicate, persistence, sync, remove, sidebar, 3 sizes, double theme")
try:run()
finally:
  if hasattr(qa,'proc'):qa.end()
  if qa.home.name.startswith('astand-gateway-page-'):shutil.rmtree(qa.home,ignore_errors=True)
