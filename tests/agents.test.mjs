import {test} from 'node:test'
import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {mkdtempSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {agents} from '../src/agents.mjs'
import {agentStatus} from '../src/session.mjs'

test('agent setup isolates failures and preserves existing installations',{skip:process.platform!=='linux'},()=>{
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
packages['codex']=('fixture',fixture.stat().st_size,'AAAA','tool','1.0.0')
assert setup_agent('codex')=='integrity'
assert not (bin/'codex').exists()
assert setup_agent('claude')=='installed'
original=(bin/'claude').readlink()
assert setup_agent('claude')=='existing'
assert (bin/'claude').readlink()==original
stamp=managed_link('claude')
assert stamp and not managed_link('codex')
assert not remove_links({'claude':'changed'})
assert (bin/'claude').readlink()==original
assert remove_links({'claude':stamp})
assert original.exists() and not (bin/'claude').is_symlink()
(bin/'claude').symlink_to(original)
assert not managed_link('claude') and not remove_links({'claude':stamp})
assert (bin/'claude').readlink()==original
(bin/'claude').unlink()
exe(bin/'claude','echo user')
assert not remove_links({'claude':stamp})
assert 'user' in (bin/'claude').read_text()
exe(bin/'codex','exit 1')
assert setup_agent('codex')=='verify'
assert 'exit 1' in (bin/'codex').read_text()
(bin/'codex').unlink()
(bin/'codex').symlink_to('missing')
assert setup_agent('codex')=='conflict'
assert len((home/'attempts').read_text().splitlines())==2
print('ok')
`],{env:{HOME:home,PATH:'/usr/bin:/bin'},encoding:'utf8'})
    assert.equal(result.trim(),'ok')
  }finally{rmSync(home,{recursive:true,force:true})}
})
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
