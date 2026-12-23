import {agents} from './agents.mjs'
// Runs over an authenticated SSH channel. No repository scripts or user-supplied shell fragments.
export const bootstrap = String.raw`
import sys, os, subprocess as sp, json, platform, tempfile, signal, time, select, pathlib, hashlib, shutil
from pathlib import Path
os.umask(0o077)
root,name,sha,repo,port=sys.argv[1:6]
class Blocked(Exception): pass
def check():
    identity=os.environ.get("CODESPACE_NAME")
    if not identity:
        # Non-interactive SSH can omit environment variables available at login.
        try:
            identity=sp.check_output(["/bin/bash","-lc",'printf "%s" "$CODESPACE_NAME"'],stdin=sp.DEVNULL,stderr=sp.DEVNULL,cwd=Path.home(),timeout=8,text=True).strip()
        except (OSError,sp.SubprocessError): pass
    if not identity: raise Blocked("name_missing")
    if identity!=name: raise Blocked("name_mismatch")
    os.environ["CODESPACE_NAME"]=name
    if not Path(root).is_dir(): raise Blocked("root_missing")
    def git(stage,*args):
        try:
            return sp.check_output(["git","--no-optional-locks","-C",root,*args],stdin=sp.DEVNULL,stderr=sp.DEVNULL,timeout=15)
        except FileNotFoundError: raise Blocked("git_missing")
        except sp.TimeoutExpired: raise Blocked("git_timeout")
        except sp.CalledProcessError: raise Blocked(stage)
    if git("root_git","rev-parse","--show-toplevel").strip()!=os.fsencode(root): raise Blocked("root_mismatch")
    if git("head_git","rev-parse","HEAD").strip()!=sha.encode(): raise Blocked("head_mismatch")
    raw=git("origin_git","remote","get-url","origin").strip().decode("utf8","replace").lower()
    import re
    match=re.fullmatch(r"(?:https://(?:[^/@?#\s]+@)?github\.com(?::443)?/|git@github\.com:|ssh://git@github\.com(?::22)?/)([\w.-]+/[\w.-]+)/?",raw)
    if not match or match[1] not in (repo,repo+".git"): raise Blocked("origin_mismatch")
    status=git("status_git","status","--porcelain=v1","-z","--untracked-files=normal","--ignore-submodules=none")
    if status:
        entries=status.split(b"\0")
        if all(row.startswith(b"?? ") for row in entries if row): raise Blocked("untracked")
        raise Blocked("dirty")
${agents}
def quit(*args): raise SystemExit()
for sig in [signal.SIGHUP,signal.SIGTERM,signal.SIGINT]: signal.signal(sig,quit)
def emit(x): print(json.dumps(x),flush=True)
def stop(profile):
    try:
        lock=json.loads((profile/"orcad.lock").read_text())
        pid=int(lock["pid"])
        if pid>1 and Path("/proc/%s/stat"%pid).read_text().rsplit(")",1)[1].split()[19]==lock["linuxStartTicks"]:
            os.kill(pid,signal.SIGTERM)
    except (OSError,ValueError,KeyError,IndexError): pass
# The pinned Orca Server runs without a window. Address its connected viewers.
# Keep authentication inside this profile, on its verified local daemon socket.
def focus(repo_id):
    import socket,struct,uuid
    if str(uuid.UUID(repo_id))!=repo_id: return False
    meta_path=profile/"orca-runtime.json"
    if meta_path.is_symlink(): return False
    meta=json.loads(meta_path.read_text())
    lock=json.loads(lockfile.read_text())
    pid=int(lock["pid"])
    if pid!=meta["pid"] or pid<=1 or Path("/proc/%d/stat"%pid).read_text().rsplit(")",1)[1].split()[19]!=lock["linuxStartTicks"]: return False
    endpoint=next(t["endpoint"] for t in meta["transports"] if t["kind"]=="unix")
    with socket.socket(socket.AF_UNIX,socket.SOCK_STREAM) as client:
        client.settimeout(4)
        client.connect(endpoint)
        peer,uid,_=struct.unpack("3i",client.getsockopt(socket.SOL_SOCKET,socket.SO_PEERCRED,12))
        if peer!=pid or uid!=os.getuid(): return False
        key=repo_id+"::"+root
        nonce=str(uuid.uuid4())
        request=dict(id=nonce,method="worktree.activate",authToken=meta["authToken"],params=dict(worktree="id:"+key,navigation="clients"))
        client.sendall((json.dumps(request)+"\n").encode())
        reply=json.loads(client.makefile("rb").readline(65536))
        result=reply.get("result",{})
        return reply.get("id")==nonce and reply.get("ok")==True and result.get("activated")==True and result.get("worktreeId")==key
stage="checkout"
profile=None
try:
    check()
    stage="platform"
    if platform.machine()!="x86_64" or platform.system()!="Linux": raise ValueError()
    stage="install"
    cache=Path.home()/".cache"/"orca-pr-server"
    cache.mkdir(parents=True,exist_ok=True,mode=0o700)
    archive=cache/"1.4.314-x64.tar.gz"
    digest="4ca1aec3f1234d2aa7102858b7592d131fdb42571f76baa1767d9bb6b8f2d0fe"
    archive_size=70232880
    def valid(p):
        if not p.is_file() or p.stat().st_size!=archive_size: return False
        h=hashlib.sha256()
        with p.open("rb") as f:
            for chunk in iter(lambda:f.read(1048576),b""): h.update(chunk)
        return h.hexdigest()==digest
    if shutil.disk_usage(cache).free<400*1024*1024: raise ValueError()
    if not valid(archive):
        with tempfile.TemporaryDirectory(dir=cache) as folder:
            tmp=Path(folder)/"archive"
            sp.run(["curl","-q","-fsSL","--proto","=https","--max-time","150","--max-filesize",str(archive_size),"-o",tmp,"https://github.com/stablyai/orca/releases/download/v1.4.314/orca-server-linux-x64.tar.gz"],check=True)
            if not valid(tmp): raise ValueError()
            tmp.replace(archive)
    app=cache/"orca-server-1.4.314-linux-x64"
    if not app.exists():
        with tempfile.TemporaryDirectory(dir=cache) as folder:
            sp.run(["tar","-xzf",archive,"-C",folder],check=True)
            (Path(folder)/app.name).rename(app)
    check()
    os.environ["PATH"]=str(Path.home()/".local"/"bin")+os.pathsep+os.environ.get("PATH",os.defpath)
    pipe=os.fdopen(0,"rb",buffering=0,closefd=False)
    def cancelled():
        while select.select([pipe],[],[],0)[0]:
            if pipe.readline(64).strip()!=b"ping": raise SystemExit()
    results={}
    for tool in packages:
        cancelled()
        emit({"progress":tool})
        results[tool]=setup_agent(tool,cancelled)
    cancelled()
    emit({"progress":"server"})
    check()
    stage="serve"
    import fcntl
    directory=cache/("workspace-"+name)
    directory.mkdir(mode=0o700,exist_ok=True)
    if directory.is_symlink() or directory.resolve().parent!=cache.resolve() or Path.home().resolve() not in directory.resolve().parents: raise ValueError()
    guard=open(directory/".review-lock","a")
    try: fcntl.flock(guard,fcntl.LOCK_EX|fcntl.LOCK_NB)
    except BlockingIOError: raise Blocked("in_use")
    # A live server may belong to another session. Only stop a server we launched.
    lockfile=directory/"orcad.lock"
    if lockfile.exists():
        try:
            old=json.loads(lockfile.read_text())
            if Path("/proc/%d"%int(old["pid"])).exists() and Path("/proc/%d/stat"%int(old["pid"])).read_text().rsplit(")",1)[1].split()[19]==old["linuxStartTicks"]: raise Blocked("in_use")
        except (OSError,ValueError,KeyError,IndexError): pass
    env={k:v for k,v in os.environ.items() if not k.startswith("ORCA_")}
    env["ORCA_USER_DATA_PATH"]=str(directory)
    result=sp.run([app/"bin/orca-ide","serve","--bind","127.0.0.1","--refuse-public","--port",port,"--pairing-address","127.0.0.1:"+port,"--project-root",root,"--recipe-json"],env=env,cwd=Path.home(),stdin=sp.DEVNULL,stdout=sp.PIPE,stderr=sp.DEVNULL,timeout=50,check=True)
    profile=directory
    stage="checkout"
    check()
    emit(dict(json.loads(result.stdout),agents=results,auth=auth_states(results)))
    while select.select([pipe],[],[],90)[0]:
        msg=pipe.readline(64).decode().strip()
        if msg=="ping": continue
        if msg.startswith("focus "):
            try: sent=focus(msg[6:])
            except Exception: sent=False
            emit({"requested":sent})
            continue
        if msg=="auth":
            emit({"auth":auth_states(results)})
            continue
        if msg!="check": break
        check()
        emit({"verified":sha})
except Blocked as e: emit({"failed":str(e)})
except Exception: emit({"failed":stage})
finally:
    if profile:
        stop(profile)
        for i in range(60):
            if not (profile/"orcad.lock").exists(): break
            time.sleep(.1)

`
