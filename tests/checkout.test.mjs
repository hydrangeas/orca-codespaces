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
      'try: check()\nexcept Blocked as e: print(e)\n',root,name,expected,'team/app','1'],{env,encoding:'utf8'}).trim()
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
    const result=execFileSync('/bin/sh',['-c',cmd],{env:{...env,CODESPACE_NAME:'other'},encoding:'utf8'})
    assert.equal(JSON.parse(result).failed,'name_mismatch')
    assert.ok(Object.values(remoteFailure('secret')).every(text => !text.includes('secret')))
  }finally{rmSync(root,{recursive:true,force:true})}
})
