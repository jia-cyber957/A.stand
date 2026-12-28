import os,sys,subprocess,pathlib,tempfile,shutil
P=pathlib.Path
bins=list((P(os.environ["APPDATA"])/"npm"/"node_modules"/"@openai"/"codex").rglob("codex.exe"))
assert bins
target=next((k for k in sys.argv if k in ("codex","deepseek-harness","claude-code","opencode","codebuddy")),"codex")
with tempfile.TemporaryDirectory(prefix="astand-empty-profile-",ignore_cleanup_errors=True) as h:
 env={k:os.environ[k] for k in ("SystemRoot","WINDIR","ComSpec","PATHEXT","OS","PROCESSOR_ARCHITECTURE")}
 home=str(P(h).resolve())
 env.update(HOME=home,USERPROFILE=home,CODEX_HOME=home,TEMP=home,TMP=home,APPDATA=home,LOCALAPPDATA=home,
  ASTAND_DATA_DIR=home,HTTP_PROXY="http://127.0.0.1:1",HTTPS_PROXY="http://127.0.0.1:1",ALL_PROXY="http://127.0.0.1:1",
  NO_PROXY="127.0.0.1,localhost,::1",ASTAND_DISABLE_AUTO_QUOTA="1",
  PATH=os.pathsep.join([str(P(shutil.which("node")).parent),str(bins[0].parent),str(P(os.environ["APPDATA"])/"npm"),env["SystemRoot"]+"/System32",env["SystemRoot"]+"/System32/WindowsPowerShell/v1.0"]))
 env.update(DSH_HOME=home+"/.dsh",CLAUDE_CONFIG_DIR=home+"/.claude",CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC="1",DISABLE_AUTOUPDATER="1",OPENCODE_DISABLE_MODELS_FETCH="1",OPENCODE_DISABLE_AUTOUPDATE="1",OPENCODE_DISABLE_DEFAULT_PLUGINS="1",CODEBUDDY_CONFIG_DIR=home+"/.codebuddy",XDG_DATA_HOME=home+"/dataHome",XDG_STATE_HOME=home+"/stateHome",XDG_CACHE_HOME=home+"/cacheHome",XDG_CONFIG_HOME=home+"/configHome",npm_config_offline="true",GIT_CONFIG_NOSYSTEM="1")
 p=subprocess.run([env["ComSpec"],"/d","/c","codebuddy.cmd","--help"] if "--help-only" in sys.argv else [shutil.which("node"),str(P(__file__).with_name("qa-native-mcp.mjs").resolve() if "--through-mcp" in sys.argv else P(__file__).with_suffix(".mjs").resolve()),target]+sys.argv[3:],cwd=home,env=env,stdout=subprocess.PIPE,stderr=subprocess.STDOUT,timeout=65,creationflags=subprocess.CREATE_NO_WINDOW)
 print(p.stdout.decode("utf8",errors="ignore")[:18000]);print("result",p.returncode);sys.exit(p.returncode)
