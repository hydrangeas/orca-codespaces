import {agents} from './agents.mjs'
// Runs over an authenticated SSH channel. No repository scripts or user-supplied shell fragments.
export const bootstrap = String.raw`
import sys, os, subprocess as sp, json, platform, tempfile, signal, time, select, fcntl, hashlib, shutil, stat, re
from pathlib import Path
os.umask(0o077)
root,name,sha,repo,mode,port=sys.argv[1:7]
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
    match=re.fullmatch(r"(?:https://(?:[^/@?#\s]+@)?github\.com(?::443)?/|git@github\.com:|ssh://git@github\.com(?::22)?/)([\w.-]+/[\w.-]+)/?",raw)
    if not match or match[1] not in (repo,repo+".git"): raise Blocked("origin_mismatch")
    status=git("status_git","status","--porcelain=v1","-z","--untracked-files=normal","--ignore-submodules=none")
    if status:
        entries=status.split(b"\0")
        if all(row.startswith(b"?? ") for row in entries if row): raise Blocked("untracked")
        raise Blocked("dirty")
${agents}
# SIGHUP can arrive between spawning the server and saving its handle.
defer_quit=pending_quit=False
def quit(*args):
    global pending_quit
    if not defer_quit: raise SystemExit()
    pending_quit=True
for sig in [signal.SIGHUP,signal.SIGTERM,signal.SIGINT]: signal.signal(sig,quit)
def emit(x): print(json.dumps(x),flush=True)
# Read only the documented, bounded startup record from our foreground child.
def ready(child,pipe):
    deadline=time.monotonic()+50
    line=bytearray()
    while b"\n" not in line:
        remaining=deadline-time.monotonic()
        if remaining<=0: raise ValueError()
        readable=select.select([child.stdout,pipe],[],[],remaining)[0]
        if not readable: raise ValueError()
        if pipe in readable and pipe.readline(64).strip()!=b"ping": raise SystemExit()
        if child.stdout not in readable: continue
        chunk=os.read(child.stdout.fileno(),4096)
        if not chunk:
            if child.wait(timeout=2)==3: raise Blocked("in_use")
            raise ValueError()
        line.extend(chunk)
        if len(line)>65536: raise ValueError()
    info=json.loads(line)
    endpoint="ws://127.0.0.1:"+port
    if info["type"]!="orca_server_ready" or type(info["schemaVersion"]) is not int or info["schemaVersion"]!=1: raise ValueError()
    if any(info[k]!=endpoint for k in ("endpoint","boundEndpoint","advertisedEndpoint")): raise ValueError()
    pairing=info["pairing"]
    if mode=="reuse":
        if pairing["available"] is not False or pairing.get("url"): raise ValueError()
        return None
    if pairing["available"] is not True or pairing["scope"]!="runtime" or pairing["endpoint"]!=endpoint: raise ValueError()
    return pairing["url"]

def stop(child):
    if child.poll() is not None: return
    child.terminate()
    try: child.wait(timeout=6)
    except sp.TimeoutExpired:
        child.kill()
        child.wait()

def regular_file(path):
    f=os.fdopen(os.open(path,os.O_RDONLY|os.O_NOFOLLOW|os.O_NONBLOCK),"rb")
    info=os.fstat(f.fileno())
    if not stat.S_ISREG(info.st_mode) or info.st_nlink!=1:
        f.close()
        raise ValueError()
    return f

# Keep a stable executable path for Orca-managed terminals across reconnects.
# The pinned tree covers every relative path, file type, executable bit and file digest.
def tree_hash(app):
    if app.resolve()!=app or not app.is_dir() or app.stat().st_mode&0o022: raise ValueError()
    # Unlike glob, iterdir propagates errors in unreadable directories.
    def entries(folder):
        for path in sorted(folder.iterdir()):
            st=path.lstat()
            if st.st_mode&0o022: raise ValueError()
            yield path,st
            if stat.S_ISDIR(st.st_mode): yield from entries(path)
    tree=hashlib.sha256()
    remaining=200*1024*1024
    for path,st in entries(app):
        tree.update(os.fsencode(path.relative_to(app))+b"\0")
        if stat.S_ISDIR(st.st_mode):
            tree.update(b"d")
            continue
        if not stat.S_ISREG(st.st_mode) or st.st_nlink!=1: raise ValueError()
        remaining-=st.st_size
        if remaining<0: raise ValueError()
        tree.update(b"x" if st.st_mode&0o111 else b"f")
        h=hashlib.sha256()
        with regular_file(path) as f:
            for chunk in iter(lambda:f.read(1048576),b""): h.update(chunk)
        tree.update(h.digest())
    return tree.hexdigest()

stage="checkout"
server=None
try:
    check()
    stage="platform"
    if platform.machine()!="x86_64" or platform.system()!="Linux": raise ValueError()
    stage="install"
    cache=Path.home()/".cache"/"orca-pr-server"
    directory=cache/("workspace-"+name)
    for folder in [cache,directory]:
        if folder.resolve()!=folder: raise ValueError()
        folder.mkdir(parents=True,exist_ok=True,mode=0o700)
        if folder.stat().st_mode&0o022: raise ValueError()
    guard=os.open(directory/".review-lock",os.O_CREAT|os.O_WRONLY|os.O_NOFOLLOW|os.O_NONBLOCK,0o600)
    if not stat.S_ISREG(os.fstat(guard).st_mode): raise ValueError()
    try: fcntl.flock(guard,fcntl.LOCK_EX|fcntl.LOCK_NB)
    except BlockingIOError: raise Blocked("in_use")
    archive=cache/"1.4.314-x64.tar.gz"
    digest="4ca1aec3f1234d2aa7102858b7592d131fdb42571f76baa1767d9bb6b8f2d0fe"
    archive_size=70232880
    def verified(p):
        try: f=regular_file(p)
        except FileNotFoundError: return None
        if os.fstat(f.fileno()).st_size==archive_size:
            h=hashlib.sha256()
            for chunk in iter(lambda:f.read(1048576),b""): h.update(chunk)
            if h.hexdigest()==digest:
                f.seek(0)
                return f
        f.close()
        return None
    app=cache/"orca-server-1.4.314-linux-x64"
    expected_tree="9c9971e5fc305d637d63096c517c5d23c38c50827c1e930dafce79de61d0822c"
    if not os.path.lexists(app):
        if shutil.disk_usage(cache).free<400*1024*1024: raise ValueError()
        with tempfile.TemporaryDirectory(dir=cache) as folder:
            source=verified(archive)
            if not source:
                tmp=Path(folder)/"archive"
                sp.run(["curl","-q","-fsSL","--proto","=https","--max-time","150","--max-filesize",str(archive_size),"-o",tmp,"https://github.com/stablyai/orca/releases/download/v1.4.314/orca-server-linux-x64.tar.gz"],check=True)
                source=verified(tmp)
                if not source: raise ValueError()
                tmp.replace(archive)
            with source:
                sp.run(["tar","-xzf","-","-C",folder],stdin=source,timeout=45,check=True)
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
    stage="install"
    if tree_hash(app)!=expected_tree: raise ValueError()
    cancelled()
    stage="serve"
    env={k:v for k,v in os.environ.items() if not k.startswith("ORCA_")}
    env["ORCA_USER_DATA_PATH"]=str(directory)
    args=[app/"bin/orca-ide","serve","--bind","127.0.0.1","--refuse-public","--port",port,"--project-root",root,"--json"]
    if mode=="reuse": args+=["--no-pairing"]
    elif mode=="pair": args+=["--pairing-address","127.0.0.1:"+port]
    else: raise ValueError()
    defer_quit=True
    server=sp.Popen(args,env=env,cwd=Path.home(),stdin=sp.DEVNULL,stdout=sp.PIPE,stderr=sp.DEVNULL,bufsize=0)
    defer_quit=False
    if pending_quit: raise SystemExit()
    code=ready(server,pipe)
    stage="checkout"
    check()
    cancelled()
    links={k:stamp for k in packages if (stamp:=managed_link(k))}
    auth=auth_states(results)
    cancelled()
    if server.poll() is not None: raise Blocked("serve")
    emit(dict(pairingCode=code,projectRoot=root,agents=results,auth=auth,links=list(links)))
    # A closed SSH pipe, server exit or missing heartbeat ends the session.
    deadline=time.monotonic()+90
    while server.poll() is None:
        remaining=deadline-time.monotonic()
        if remaining<=0: break
        readable=select.select([pipe,server.stdout],[],[],remaining)[0]
        if server.stdout in readable and not os.read(server.stdout.fileno(),4096): break
        if pipe not in readable: continue
        msg=pipe.readline(64).strip()
        deadline=time.monotonic()+90
        if msg==b"ping": continue
        if msg==b"auth":
            emit({"auth":auth_states(results)})
            continue
        if msg==b"unlink":
            try: removed=remove_links(links)
            except OSError: removed=False
            # A failed recheck may mean a link has changed or is already gone.
            for tool in links: results[tool]="unknown"
            links.clear()
            emit({"removed":removed})
            continue
        if msg!=b"check": break
        check()
        if server.poll() is not None: raise Blocked("serve")
        emit({"verified":sha})
except Blocked as e: emit({"failed":str(e)})
except Exception: emit({"failed":stage})
finally:
    defer_quit=True
    if server is not None: stop(server)
`
