import {test} from 'node:test'
import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {mkdtempSync,writeFileSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {transportArgs,remoteFailure} from '../src/session.mjs'
import {bootstrap} from '../src/server.mjs'
test('checkout and origin checks on isolated Git, no server or network',{skip:process.platform==='win32'},()=>{
  const root=mkdtempSync(join(tmpdir(),'orca-checkout-'))
  try{
    const env={HOME:root,PATH:'/usr/bin:/bin:/usr/local/bin',CODESPACE_NAME:'demo',GIT_CONFIG_NOSYSTEM:'1'}
    const git=(...args)=>execFileSync('git',args,{cwd:root,env,encoding:'utf8'}).trim()
    git('init','-q')
    writeFileSync(join(root,'a'),'original')
    git('add','a')
    git('-c','user.name=Test','-c','user.email=test@example.invalid','commit','-qm','fixture')
    const sha=git('rev-parse','HEAD')
    git('remote','add','origin','https://github.com/team/App.git')
    const check=(name='demo',expected=sha)=>execFileSync('python3',['-I','-c',bootstrap.split('def quit')[0]+
      'try: check()\nexcept Blocked as e: print(e)\n',root,name,expected,'team/app','pair','1'],{env,encoding:'utf8'}).trim()
    assert.equal(check(),'')
    assert.equal(check('wrong'),'name_mismatch')
    assert.equal(check('demo','f'.repeat(40)),'head_mismatch')
    for(const url of ['https://git@github.com/team/app.git/','ssh://git@github.com:22/team/app','git@github.com:team/app']){
      git('remote','set-url','origin',url)
      assert.equal(check(),'')
    }
    for(const url of ['https://github.com@evil.invalid/team/app','https://github.com/team/app2','https://github.com/team/app?secret']){
      git('remote','set-url','origin',url)
      assert.equal(check(),'origin_mismatch')
    }
    git('remote','set-url','origin','https://github.com/team/app')
    writeFileSync(join(root,'b'),'keep')
    assert.equal(check(),'untracked')
    writeFileSync(join(root,'a'),'keep')
    assert.equal(check(),'dirty')
    assert.equal(git('rev-parse','HEAD'),sha)
    assert.equal(git('status','--short'),'M a\n?? b')
    const cmd=transportArgs('Host x\nUser x\nIdentityFile x\nx\nProxyCommand x','orca-cs-1-1','/workspaces/app','demo',{sha,repository:'team/app'},12345).at(-1)
    assert.ok(cmd.length<8000)
    const result=execFileSync('/bin/sh',['-c',cmd],{env:{...env,CODESPACE_NAME:'other'},input:bootstrap+'\0',encoding:'utf8'})
    assert.equal(JSON.parse(result).failed,'name_mismatch')
    assert.ok(Object.values(remoteFailure('secret')).every(text => !text.includes('secret')))
  }finally{rmSync(root,{recursive:true,force:true})}
})

function serverFixture(checks){
  execFileSync('python3',['-I','-c',`
${bootstrap.split('stage="checkout"')[0]}
${checks}
`,'/workspaces/app','demo','a'.repeat(40),'team/app','pair','40555'],{timeout:15000})
}

test('server readiness is bounded, checks the loopback endpoint and respects SSH EOF',{skip:process.platform==='win32'},()=>serverFixture(`
from unittest.mock import patch
endpoint="ws://127.0.0.1:40555"
reader,writer=os.pipe()
pipe=os.fdopen(reader,"rb",buffering=0)
pairing=dict(available=True,scope="runtime",endpoint=endpoint,url="offer")
info=dict(type="orca_server_ready",schemaVersion=1,endpoint=endpoint,boundEndpoint=endpoint,
          advertisedEndpoint=endpoint,pairing=pairing)
def read(record):
    with tempfile.TemporaryFile() as buf:
        buf.write(json.dumps(record).encode()+b"\\n")
        buf.seek(0)
        return ready(type("Child",(),{"stdout":buf})(),pipe)
def rejects(change):
    try: read(dict(info,**change))
    except (ValueError,KeyError): return
    raise AssertionError("accepted unexpected server output")
assert read(info)=="offer"
os.write(writer,b"ping\\n")
assert read(info)=="offer"
for field in ["endpoint","boundEndpoint","advertisedEndpoint","type","schemaVersion"]:
    rejects({field:"other"})
for key in ["scope","endpoint","available"]: rejects({"pairing":dict(pairing,**{key:"other"})})
rejects({"excess":"x"*65536})
with patch("select.select",return_value=([],[],[])): rejects({})
mode="reuse"
rejects({})
assert read(dict(info,pairing={"available":False})) is None
rejects({"pairing":dict(pairing,available=False)})
os.close(writer)
try: read(info)
except SystemExit: pass
else: raise AssertionError("did not cancel during startup")
`))

const linux={skip:process.platform!=='linux'||process.arch!=='x64'}
test('cached server verification covers contents, mode, paths and links',linux,()=>serverFixture(`
with tempfile.TemporaryDirectory() as folder:
    app=Path(folder)
    exe=app/"server"
    exe.write_text("one")
    original=tree_hash(app)
    exe.write_text("two")
    assert tree_hash(app)!=original
    exe.write_text("one")
    exe.chmod(0o700)
    assert tree_hash(app)!=original
    exe.chmod(0o600)
    assert tree_hash(app)==original
    extra=app/"extra"
    extra.mkdir()
    assert tree_hash(app)!=original
    extra.rmdir()
    for create in [lambda:extra.symlink_to(exe),lambda:os.link(exe,extra),lambda:os.mkfifo(extra)]:
        create()
        try: tree_hash(app)
        except ValueError: pass
        else: raise AssertionError("accepted redirected file")
        extra.unlink()
`))

// Exercise the real pipe and child process lifecycle using a tiny local server.
const fixtureBootstrap=bootstrap.replace('stage="checkout"',`
def check(): pass
packages={"claude":packages["claude"]} if os.environ.get("TEST_LINK") else {}
def setup_agent(*args): return "existing"
if os.environ.get("TEST_INTERRUPT"):
    spawn=sp.Popen
    def interrupted(*args,**kwargs):
        child=spawn(*args,**kwargs)
        assert select.select([child.stdout],[],[],3)[0]
        os.kill(os.getpid(),signal.SIGHUP)
        return child
    sp.Popen=interrupted
stage="checkout"`).replace(/expected_tree="[a-f0-9]+"/,'expected_tree=os.environ["TEST_TREE"]')

test('the bootstrap verifies the cache before launch and stops only its own foreground server',linux,()=>serverFixture(`
source=${JSON.stringify(fixtureBootstrap)}
with tempfile.TemporaryDirectory() as folder:
    home=Path(folder)
    cache=home/".cache"/"orca-pr-server"
    profile=cache/"workspace-demo"
    app=cache/"orca-server-1.4.314-linux-x64"
    exe=app/"bin"/"orca-ide"
    exe.parent.mkdir(parents=True)
    exe.write_text("""#!/usr/bin/env python3
import json,signal,sys
from pathlib import Path
def stop(*args):
    Path("stopped").touch()
    raise SystemExit()
signal.signal(signal.SIGTERM,stop)
signal.alarm(10)
Path("started").touch()
endpoint="ws://127.0.0.1:40555"
if "--no-pairing" in sys.argv:
    assert "--pairing-address" not in sys.argv
    pairing=dict(available=False)
else:
    assert sys.argv[sys.argv.index("--pairing-address")+1]=="127.0.0.1:40555"
    pairing=dict(available=True,scope="runtime",endpoint=endpoint,url="offer")
print(json.dumps(dict(type="orca_server_ready",schemaVersion=1,endpoint=endpoint,boundEndpoint=endpoint,
    advertisedEndpoint=endpoint,pairing=pairing)),flush=True)
signal.pause()
""")
    exe.chmod(0o700)
    env=dict(PATH=os.defpath,HOME=folder,TEST_TREE=tree_hash(app))
    def start(mode):
        return sp.Popen([sys.executable,"-I","-u","-c",source,root,name,sha,repo,mode,port],
                        env=env,stdin=sp.PIPE,stdout=sp.PIPE)
    with sp.Popen([sys.executable,"-c","import time;time.sleep(10)"]) as other:
        try:
            for mode in ["pair","reuse"]:
                with start(mode) as session:
                    if mode=="reuse":
                        assert json.loads(session.stdout.readline())=={"progress":"claude"}
                    assert json.loads(session.stdout.readline())=={"progress":"server"}
                    offer=json.loads(session.stdout.readline())
                    assert offer["pairingCode"]==("offer" if mode=="pair" else None)
                    if mode=="pair":
                        assert offer["links"]==[]
                    else:
                        assert offer["links"]==["claude"]
                        def send(command):
                            session.stdin.write(command+b"\\n")
                            session.stdin.flush()
                            return json.loads(session.stdout.readline())
                        assert send(b"check")=={"verified":sha} and link.is_symlink()
                        assert send(b"unlink")=={"removed":True}
                        assert not link.is_symlink() and target.is_file()
                        assert send(b"unlink")=={"removed":False}
                        assert send(b"auth")=={"auth":{}}
                    with start(mode) as competing:
                        assert json.loads(competing.stdout.readline())=={"failed":"in_use"}
                    # A replacement lock with a live PID must never redirect shutdown.
                    ticks=Path("/proc/%d/stat"%other.pid).read_text().rsplit(")",1)[1].split()[19]
                    (profile/"orcad.lock").write_text(json.dumps(dict(pid=other.pid,linuxStartTicks=ticks)))
                    session.stdin.close()
                    assert session.wait(timeout=3)==0 and other.poll() is None
                    (home/"stopped").unlink()
                    (home/"started").unlink()
                if mode=="pair":
                    # Only a link carrying an installation record is offered on reconnect.
                    link=home/".local/bin/claude"
                    link.parent.mkdir(parents=True)
                    target=home/".local/share/orca-pr-agents/claude-1.0.0-tmp12345678/claude"
                    target.parent.mkdir(parents=True)
                    target.write_text("#!/bin/sh\\nexit 1\\n")
                    target.chmod(0o700)
                    link.symlink_to(target)
                    (target.parent/".orca-link").write_text(link_stamp(link.lstat(),target))
                    env["TEST_LINK"]="1"
        finally: other.terminate()
    del env["TEST_LINK"]
    env["TEST_INTERRUPT"]="1"
    with start("reuse") as session:
        assert session.wait(timeout=5)==0
        (home/"stopped").unlink()
        (home/"started").unlink()
    del env["TEST_INTERRUPT"]
    exe.write_text(exe.read_text()+"# changed")
    with start("reuse") as session:
        assert json.loads(session.stdout.readline())=={"progress":"server"}
        assert json.loads(session.stdout.readline())=={"failed":"install"}
        assert not (home/"started").exists()
    guard=profile/".review-lock"
    guard.unlink()
    os.mkfifo(guard)
    with start("reuse") as session:
        assert json.loads(session.stdout.readline())=={"failed":"install"}
    (home/".cache").rename(home/"redirected")
    (home/".cache").symlink_to(home/"redirected")
    guard.unlink()
    with start("pair") as session:
        assert json.loads(session.stdout.readline())=={"failed":"install"}
        assert not guard.exists()
`))
