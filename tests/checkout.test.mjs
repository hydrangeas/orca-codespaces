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

test('public server readiness is bounded and bound to this loopback session',{skip:process.platform==='win32'},()=>{
  const output=execFileSync('python3',['-I','-c',`
${bootstrap.split('stage="checkout"')[0]}
from unittest.mock import patch
endpoint="ws://127.0.0.1:40555"
pairing=dict(available=True,scope="runtime",endpoint=endpoint,url="offer")
info=dict(type="orca_server_ready",schemaVersion=1,endpoint=endpoint,boundEndpoint=endpoint,
          advertisedEndpoint=endpoint,pairing=pairing)
def read(record):
    with tempfile.TemporaryFile() as buf:
        buf.write(json.dumps(record).encode()+b"\\n")
        buf.seek(0)
        return ready(type("Child",(),{"stdout":buf})())
def rejects(change):
    try: read(dict(info,**change))
    except (ValueError,KeyError): return
    raise AssertionError("accepted unexpected server output")
assert read(info)=="offer"
for field in ["endpoint","boundEndpoint","advertisedEndpoint","type","schemaVersion"]:
    rejects({field:"other"})
for key in ["scope","endpoint","available"]: rejects({"pairing":dict(pairing,**{key:"other"})})
rejects({"excess":"x"*65536})
with patch("select.select",return_value=([],[],[])): rejects({})
mode="reuse"
rejects({})
assert read(dict(info,pairing={"available":False})) is None
print("ok")
`,'/workspaces/app','demo','a'.repeat(40),'team/app','pair','40555'],{encoding:'utf8'})
  assert.equal(output.trim(),'ok')
})

test('cached server verification covers contents, mode, paths and links',{skip:process.platform!=='linux'},()=>{
  const output=execFileSync('python3',['-I','-c',`
${bootstrap.split('stage="checkout"')[0]}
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
    for create in [lambda:extra.symlink_to(exe),lambda:os.link(exe,extra)]:
        create()
        try: tree_hash(app)
        except ValueError: pass
        else: raise AssertionError("accepted redirected file")
        extra.unlink()
print("ok")
`,'/workspaces/app','demo','a'.repeat(40),'team/app','pair','40555'],{encoding:'utf8'})
  assert.equal(output.trim(),'ok')
})
