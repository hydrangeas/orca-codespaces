import {test} from 'node:test'
import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {mkdtempSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {agents} from '../src/agents.mjs'
import {agentStatus} from '../src/session.mjs'

const linux={skip:process.platform!=='linux'}
function agentFixture(checks){
  const home=mkdtempSync(join(tmpdir(),'agent-fixture-'))
  try{
    const result=execFileSync('python3',['-I','-c',`
import os, shutil, tempfile, hashlib, subprocess as sp, tarfile
from pathlib import Path
${agents}
home=Path.home()
root=str(home/'repo')
bin=home/'.local/bin'
bin.mkdir(parents=True)
os.environ['PATH']=str(bin)+':/usr/bin:/bin'
def exe(file,body):
    file.write_text('#!/bin/sh\\n'+body+'\\n')
    file.chmod(0o700)
exe(bin/'curl','echo attempt >> attempts; while [ "$1" != "-o" ]; do shift; done; cp fixture.tgz "$2"')
pkg=home/'package'
pkg.mkdir()
exe(pkg/'tool','echo 1.0.0')
fixture=home/'fixture.tgz'
with tarfile.open(fixture,'w:gz') as tar: tar.add(pkg,arcname='package')
digest=base64.b64encode(hashlib.sha512(fixture.read_bytes()).digest()).decode()
packages['claude']=('fixture',fixture.stat().st_size,digest,'tool','1.0.0')
${checks}
print('ok')
`],{env:{HOME:home,PATH:'/usr/bin:/bin'},encoding:'utf8'})
    assert.equal(result.trim(),'ok')
  }finally{rmSync(home,{recursive:true,force:true})}
}

test('agent setup isolates failures and preserves existing installations',linux,()=>agentFixture(`
packages['codex']=('fixture',fixture.stat().st_size,'AAAA','tool','1.0.0')
assert setup_agent('codex')=='integrity'
assert not (bin/'codex').exists()
assert setup_agent('claude')=='installed'
original=(bin/'claude').readlink()
assert setup_agent('claude')=='existing'
assert (bin/'claude').readlink()==original
exe(bin/'codex','exit 1')
assert setup_agent('codex')=='verify'
assert 'exit 1' in (bin/'codex').read_text()
(bin/'codex').unlink()
(bin/'codex').symlink_to('missing')
assert setup_agent('codex')=='conflict'
assert len((home/'attempts').read_text().splitlines())==2
`))

test('cleanup rechecks the entire confirmed set and removes only links, preserving installed packages',linux,()=>agentFixture(`
packages['codex']=packages['claude']
assert setup_agent('codex')==setup_agent('claude')=='installed'
links={k:managed_link(k) for k in packages}
assert all(links.values())
originals={k:(bin/k).readlink() for k in packages}
assert not remove_links({})
assert not remove_links(dict(links,claude='stale'))
assert all((bin/k).readlink()==v for k,v in originals.items())
assert setup_agent('claude')=='existing'
assert remove_links(links)
assert all(not os.path.lexists(bin/k) and v.is_file() for k,v in originals.items())
assert not remove_links(links)
`))

test('cleanup rechecks each remaining link if a replacement appears during removal',linux,()=>agentFixture(`
from unittest.mock import patch
packages['codex']=packages['claude']
assert setup_agent('codex')==setup_agent('claude')=='installed'
links={k:managed_link(k) for k in packages}
unlink=os.unlink
def replace_next(path,**kwargs):
    unlink(path,**kwargs)
    if path=='codex':
        exe(bin/'new','echo user')
        (bin/'new').replace(bin/'claude')
with patch('os.unlink',replace_next):
    assert not remove_links(links)
assert not (bin/'codex').is_symlink()
assert 'echo user' in (bin/'claude').read_text()
`))

test('cleanup preserves a replacement link to the same executable and a user file',linux,()=>agentFixture(`
assert setup_agent('claude')=='installed'
link=bin/'claude'
original=link.readlink()
stamp=managed_link('claude')
assert stamp
link.rename(bin/'previous')
link.symlink_to(original)
assert not managed_link('claude') and not remove_links({'claude':stamp})
assert link.readlink()==original
link.unlink()
exe(link,'echo user')
assert not remove_links({'claude':stamp})
assert 'echo user' in link.read_text()
`))

test('cleanup skips legacy installations, redirected paths and changed executables',linux,()=>agentFixture(`
assert setup_agent('claude')=='installed'
link=bin/'claude'
original=link.readlink()
stamp=managed_link('claude')
assert stamp
def preserved():
    assert not managed_link('claude') and not remove_links({'claude':stamp})
    assert link.readlink()==original
bin.rename(home/'previous')
bin.symlink_to(home/'previous')
preserved()
bin.unlink()
(home/'previous').rename(bin)
receipt=original.parent/'.orca-link'
receipt.rename(home/'receipt')
assert setup_agent('claude')=='existing'
preserved()
receipt.symlink_to(home/'receipt')
preserved()
receipt.unlink()
(home/'receipt').rename(receipt)
assert managed_link('claude')==stamp
exe(original,'echo new version')
preserved()
`))
test('panel messages expose only recognized setup states',()=>{
  assert.deepEqual(agentStatus({codex:'installed',claude:'download'}),{codex:'installed',claude:'download'})
  assert.deepEqual(agentStatus({codex:'private detail'}),{codex:'unknown',claude:'unknown'})
})

test('cold restart retries exactly once and auth probes never return raw output',()=>{
  const data=execFileSync('python3',['-I','-c',`
import os,shutil,subprocess as sp,json
from pathlib import Path
from unittest.mock import patch
${agents}
root="/workspaces/repo"
with patch("shutil.which",return_value="/bin/true"),patch("time.sleep"),patch("subprocess.check_output",side_effect=[sp.TimeoutExpired("claude",12),b"2.1"]) as mock:
    assert setup_agent("claude")=="existing" and mock.call_count==2
    with patch("subprocess.run",side_effect=[
      sp.CompletedProcess([],0,b"secret"),
      sp.CompletedProcess([],1,b'{"loggedIn":false,"email":"secret"}'),
      sp.CompletedProcess([],1,b"Not logged in"),
      sp.CompletedProcess([],0,b'{"loggedIn":true}'),
      sp.TimeoutExpired("claude",10)]):
        assert auth_states({"codex":"existing","claude":"installed"})=={"codex":"in","claude":"out"}
        assert auth_states({"codex":"existing","claude":"existing"})=={"codex":"out","claude":"in"}
        assert auth_status("claude")=="unknown"
print("ok")
`],{encoding:'utf8'})
  assert.equal(data.trim(),'ok')
})
