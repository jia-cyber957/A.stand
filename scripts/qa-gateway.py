import json,os,sys,shutil,tempfile,subprocess,threading,queue,urllib.request,pathlib,time
from playwright.sync_api import sync_playwright
P=pathlib.Path
root=P(__file__).resolve().parents[1]
tag=sys.argv[1]
target=root/('dist' if tag=='before' or tag=='dev' else 'dist-desktop/A.stand')
out=root/'evidence'
out.mkdir(exist_ok=True)
home=P(tempfile.mkdtemp(prefix='astand-gateway-page-'))
data=home/'dev'
data.mkdir()
def start():
  global proc,base,headers
  env={k:os.environ[k] for k in ('SystemRoot','TEMP','TMP','ComSpec','WINDIR','PATHEXT') if k in os.environ}
  env.update(ASTAND_DATA_DIR=str(data),ASTAND_PORT='0',ASTAND_DESKTOP_SUPERVISED='0',ASTAND_DISABLE_AUTO_QUOTA='1',HOME=str(home),USERPROFILE=str(home),APPDATA=str(home),LOCALAPPDATA=str(home),PATH=os.pathsep.join([str(home/'bin'),str(P(shutil.which('node')).parent),os.environ['SystemRoot']+'\\System32']))
  proc=subprocess.Popen([shutil.which('node'),str(target/'daemon.mjs'),'--port','0','--data-dir',str(data),'--print-ready'],env=env,stdout=subprocess.PIPE,stderr=subprocess.DEVNULL,creationflags=subprocess.CREATE_NO_WINDOW)
  q=queue.Queue()
  def read():
    for line in proc.stdout:
      if line.startswith(b'ASTAND_DAEMON_READY '):q.put(json.loads(line.split(b' ',1)[1]))
  threading.Thread(target=read,daemon=True).start()
  info=q.get(timeout=20)
  base='http://127.0.0.1:'+str(info['port'])
  headers={'X-Astand-UI-Token':info['uiToken']}
def get():
  return json.load(urllib.request.urlopen(urllib.request.Request(base+'/api/state',headers=headers),timeout=12))
def end():
  if proc.poll() is None:proc.terminate(); proc.wait(timeout=6)
def seed():
  api=[dict(id='gateway-sample-'+str(i),modelName=m) for i,m in enumerate(['sample-pro','sample-flash','sample-mini','sample-reason','sample-text','sample-coder','sample-lite'])]
  c=[dict(id='gateway-source-'+str(i), name=n, providerId='custom',baseUrl='http://127.0.0.1:'+str(19750+i)+'/v1',models=a,enabled=True) for i,(n,a) in enumerate([('Local Alpha',api[:4]),('Local Beta',api[4:])])]
  cfg={'lang':'zh','longRunCheckinMin':15,'channels':c,'roles':{r:dict(modelId=api[0]['id'],queue=[m['id'] for m in api]) for r in ['oracle','hephaestus']}}
  (data/'settings.json').write_text(json.dumps(cfg),encoding='utf-8')
  (data/'secrets.json').write_text(json.dumps({'apiKeys':{v['id']:'fixture-not-a-real-credential' for v in c}}),encoding='utf-8')
def roles():
  page.goto(base+'/?uiToken='+headers['X-Astand-UI-Token'],wait_until='domcontentloaded')
  page.locator('[data-action="nav"][data-page="roles"]').first.click()
  page.locator('[data-role-queue=oracle]').wait_for()
  page.wait_for_timeout(300)
def shot(id):
  page.screenshot(path=str(out/(tag+'-'+id+'.png')))
def run():
  seed();start()
  print("state",list(get().keys())[:8])
  errors=[];sessions=[]
  with sync_playwright() as pw:
    b=pw.chromium.launch(channel="msedge",headless=True,args=['--disable-background-networking','--disable-sync'])
    global page
    page=b.new_page(viewport={'width':1280,'height':830},locale='zh-CN')
    page.set_default_timeout(8000)
    page.route('**/*',lambda r:r.continue_() if r.request.url.startswith(base+'/') else r.abort())
    page.on('pageerror',lambda e:errors.append(str(e)[:160]))
    page.on('request',lambda req:sessions.append(1) if '/api/sessions?' in req.url else None)
    roles();shot('roles')
    print("rows",page.locator('[data-queue-row]').count(),'context',page.get_by_text("续聊上下文管理").count(),'sessions',len(sessions),'js-errors',errors[:1])
    if tag!='before':checks(errors,sessions)
    b.close()
def checks(errors,sessions):
  def click(selector):
    page.locator(selector).first.click();page.wait_for_timeout(220)
  def state():return get()['settings']
  assert not sessions and not page.get_by_text("续聊上下文管理").count()
  assert page.locator('[data-queue-row]').count()==8
  old=state()
  assert old['longRunCheckinMin']==15
  click('[data-role="oracle"].queue-more')
  assert page.locator('[data-role-queue=oracle] [data-queue-row]').count()==7
  assert page.locator('[data-role-queue=hephaestus] [data-queue-row]').count()==4
  click('[data-role="oracle"].queue-more')
  click('[data-action=edit-note]')
  page.locator('[data-ui=note-draft]').fill('  本轮先安排 T2，保留只读边界。  ')
  shot("note")
  click('[data-action=save-note]')
  assert state()['temporaryNote']=='本轮先安排 T2，保留只读边界。'
  click('[data-action=edit-note]')
  page.locator('[data-ui=note-draft]').fill('未保存')
  page.keyboard.press("Escape")
  assert state()['temporaryNote']=='本轮先安排 T2，保留只读边界。'
  for tier,text in [('T1','sample-pro'),('T2','sample-coder'),('T3','sample-reason')]:
    click('[data-tier='+tier+'].tier-trigger')
    if tier=='T2':
      page.locator('.cascade-engine-btn').last.click()
      page.wait_for_timeout(120)
    click('.model-picker .picker-item:has-text("'+text+'")')
    assert page.locator('.model-picker').count()==0
  assert state()['apiFallbacks']=={'T1':'gateway-sample-0','T2':'gateway-sample-5','T3':'gateway-sample-3'}
  page.reload(wait_until='domcontentloaded')
  page.locator('[data-action=nav][data-page=roles]').click()
  page.locator('.tier-trigger').first.wait_for()
  assert 'sample-pro' in page.locator('.tier-trigger').first.inner_text()
  for width,height in [(1280,830),(930,680),(735,740)]:
    page.set_viewport_size({'width':width,'height':height})
    for i in [1,2,3]:
      click('.tier-trigger[data-tier=T'+str(i)+']')
      assert page.locator('.picker-item.selected').count()==1
      box=page.locator('.model-picker').bounding_box()
      side=page.locator('.content').bounding_box()
      print('picker',width,i,box,side)
      shot('picker-'+str(width)+'-'+str(i))
      assert box['x']>=side['x']-1 and box['y']>=side['y']-1 and box['x']+box['width']<=width+1 and box['y']+box['height']<=height+1
      search=page.locator('[data-ui=picker-search]')
      search.fill('sample-')
      page.wait_for_timeout(170)
      assert not page.locator('.cascade-left').count() and page.locator('.picker-item').count()==7
      search.fill('zzzzzz')
      page.wait_for_timeout(150)
      assert not page.locator('.picker-item').count()
      search.fill('')
      page.wait_for_timeout(170)
      assert page.locator('.cascade-left').count()==1
      search.dispatch_event('keydown',{'key':'Escape','isComposing':True})
      assert page.locator('.model-picker').count()==1
      page.keyboard.press('Escape')
      page.wait_for_timeout(140)
      assert not page.locator('.model-picker').count()
  page.set_viewport_size({'width':1260,'height':820})
  click('.tier-trigger[data-tier=T1]');click('.tier-trigger[data-tier=T1]')
  assert not page.locator('.model-picker').count()
  click('.tier-trigger[data-tier=T2]');click('.role-head')
  assert not page.locator('.model-picker').count()
  click('.tier-trigger[data-tier=T3]');click('.tier-clear')
  after=state()
  assert after['apiFallbacks']=={'T1':'gateway-sample-0','T2':'gateway-sample-5'}
  assert after['roles']==old['roles']
  click('[data-action=delete-note]')
  assert state()['temporaryNote']==''
  click('[data-action=cycle-theme]')
  page.wait_for_timeout(440)
  click('.tier-trigger[data-tier=T1]')
  print('theme', page.locator('html').get_attribute('data-theme'))
  assert page.locator('html').get_attribute('data-theme')=='dark'
  shot('night')
  assert not errors,errors[:2]
  assert not sessions
  print('PASS: picker, note, IME guard, revision, persistence, independent tiers, no queue change, no sessions requests.')
if __name__=='__main__':
  try:run()
  finally:
    if 'proc' in globals():end()
    shutil.rmtree(home,ignore_errors=True)
