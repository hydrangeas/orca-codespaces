import test from 'node:test'
import assert from 'node:assert/strict'
import {openWorkspace,inspectLegacy,oldProjects,changeVisibility} from '../src/desktop.mjs'

function fixture(){
  const id='12345678-1234-1234-1234-123456789012'
  const previous='12345678-1234-1234-1234-123456789013'
  const environments=[{id:previous,name:'web-pr-7-abcdef12'}]
  const job={id,root:'/workspaces/web',repoId:'current',display:'web-pr-7',target:{branch:'feature'},call:async()=>({environments})}
  const current={hostId:'runtime:'+id,id:'one',path:job.root,kind:'worktree',name:'PR #7 · web',projectId:'current',branch:'feature'}
  const old={...current,hostId:'runtime:'+previous,name:job.display,id:'two',projectId:'old'}
  const workspaces=[old,current]
  const projects=workspaces.map(w=>({hostId:w.hostId,id:w.projectId,path:w.path,kind:'git',hidden:false}))
  const actions=[]
  const host={async call(method,input){
    if(method==='workspace.readContext')return host.active?{workspaceId:host.active}:null
    if(method==='workspace.list')return {workspaces,truncated:host.partial}
    if(method==='project.list')return {projects}
    actions.push([method,input])
    if(method==='workspace.open'){if(!host.ignore)host.active=input.workspaceId;return {opened:true}}
    if(method==='project.setHidden'){projects[0].hidden=input.hidden;return input}
    throw Error()
  }}
  return {job,host,actions,current,old,environments,workspaces,projects}
}
test('desktop opens only the verified runtime, including delayed discovery',async()=>{
  const {job,host,actions,workspaces,current}=fixture()
  workspaces.pop()
  setTimeout(()=>workspaces.push(current),20)
  assert.equal(await openWorkspace(host,job,()=>true),undefined)
  assert.deepEqual(actions,[['workspace.open',{workspaceId:'one'}]])
})
test('desktop refuses ambiguous identity, wrong runtime, stale session and incomplete list',async()=>{
  for(const mutate of [x=>x.current.hostId='local',x=>x.current.branch='other',x=>x.old.id='one',
    x=>x.current.projectId='wrong',x=>x.host.partial=true,x=>x.current.path='/tmp']){
    const x=fixture()
    mutate(x)
    assert.ok(await openWorkspace(x.host,x.job,()=>true,false,async()=>{}))
    assert.equal(x.actions.length,0)
  }
  const x=fixture()
  await openWorkspace(x.host,x.job,()=>false,false)
  assert.equal(x.actions.length,0)
})
test('old project can be hidden and restored independently',async()=>{
  const {job,host,actions,old}=fixture()
  for(const hidden of [false,true]){
    const items=await oldProjects(host,job)
    assert.equal(items.length,1)
    assert.equal(items[0].hidden,hidden)
    await changeVisibility(host,job,items[0],()=>true)
    assert.deepEqual(actions.at(-1),['project.setHidden',{hostId:old.hostId,projectId:'old',hidden:!hidden}])
  }
})
test('legacy orphan must still match branch, host, root, single workspace and old name',async()=>{
  const x=fixture()
  x.environments.pop()
  const [candidate]=await oldProjects(x.host,x.job)
  assert.equal(candidate.label,'')
  for(const mutate of [x=>x.old.branch='wrong',x=>x.old.name='other',x=>x.old.path='/tmp',
      x=>x.workspaces.push({...x.old}),x=>x.environments[0].name='different',x=>x.host.partial=true]){
    const f=fixture()
    const [item]=await oldProjects(f.host,f.job)
    mutate(f)
    await assert.rejects(changeVisibility(f.host,f.job,item,()=>true))
    assert.deepEqual(f.actions,[])
  }
  await assert.rejects(changeVisibility(x.host,x.job,candidate,()=>false))
  assert.equal(x.actions.length,0)
})

import {selectDesktop} from '../src/session.mjs'
test('manual open waits for the public catalog and never asks the SSH channel to navigate',async()=>{
  const x=fixture()
  x.job.repoId=x.job.id
  const requests=[]
  x.job.link={read:async request=>requests.push(request)}
  assert.ok(await openWorkspace(x.host,x.job,()=>true,false,async()=>{}))
  assert.deepEqual(x.actions,[])
  x.current.branch='refs/heads/feature'
  let attempts=0
  const tick=async()=>{if(++attempts===2)x.current.projectId=x.job.repoId}
  assert.equal(await openWorkspace(x.host,x.job,()=>true,false,tick),undefined)
  assert.deepEqual(x.actions,[['workspace.open',{workspaceId:'one'}]])
  assert.deepEqual(requests,[])
})
test('no viewer request after disconnect, during auth or on failure to read selection',async()=>{
  const x=fixture()
  await selectDesktop(x.host,x.job,()=>false,false)
  x.job.checking=true
  assert.ok(await selectDesktop(x.host,x.job,()=>true,false))
  x.job.checking=false
  const call=x.host.call
  x.host.call=async(method,...args)=>{
    if(method==='workspace.readContext')throw Error()
    return call(method,...args)
  }
  assert.ok(await selectDesktop(x.host,x.job,()=>true,false))
  assert.deepEqual(x.actions,[])
})
test('a new manual choice during discovery takes precedence even on manual retry',async()=>{
  const x=fixture()
  x.host.active='before'
  const call=x.host.call
  x.host.call=async(method,...args)=>{
    if(method==='workspace.list')x.host.active=null
    return call(method,...args)
  }
  assert.ok(await openWorkspace(x.host,x.job,()=>true,false,async()=>{}))
  assert.deepEqual(x.actions,[])
})

test('automatic switch retries an accepted but missed event and stops on selection',async()=>{
  const x=fixture()
  x.host.ignore=true
  x.host.active='two'
  const tick=async()=>{if(x.actions.length===1)x.host.ignore=false}
  assert.equal(await openWorkspace(x.host,x.job,()=>true,true,tick),undefined)
  assert.equal(x.actions.length,2)
  assert.equal(x.host.active,'one')
})
test('manual selection and cancellation interrupt pending activation',async()=>{
  for(const cancel of [true,false]){
    const x=fixture()
    let live=true
    x.host.active='before'
    await openWorkspace(x.host,x.job,()=>live,true,async()=>{
      if(cancel)live=false
      else x.host.active='manual'
    })
    assert.deepEqual(x.actions,[])
  }
})
test('unconfirmed desktop requests are bounded and reported without an SSH fallback',async()=>{
  const x=fixture()
  x.host.ignore=true
  x.job.repoId=x.current.projectId=x.job.id
  let requests=0
  x.job.link={read:async()=>{requests++;return {requested:true}}}
  assert.match((await openWorkspace(x.host,x.job,()=>true,true,async()=>{})).ja,/確認できません/)
  assert.equal(requests,0)
  assert.equal(x.actions.length,3)
})
test('host missing from worktree requires unique project ownership',async()=>{
  const x=fixture()
  x.old.hostId=x.current.hostId=null
  assert.equal(await openWorkspace(x.host,x.job,()=>true,false,async()=>{}),undefined)
  const [item]=await oldProjects(x.host,x.job)
  assert.equal(item.projectId,'old')
  x.projects.push({...x.projects[0],hostId:'local'})
  await assert.rejects(changeVisibility(x.host,x.job,item,()=>true))
})
test('two legacy projects remain separate and offline registrations are read only',async()=>{
  const x=fixture()
  const id=x.job.id.slice(0,-1)+'4'
  x.projects.push({...x.projects[0],hostId:'runtime:'+id,id:'second'})
  x.workspaces.push({...x.old,hostId:'runtime:'+id,projectId:'second',id:'three'})
  assert.equal((await oldProjects(x.host,x.job)).length,2)
  x.workspaces.shift()
  const report=await inspectLegacy(x.host,x.job)
  assert.equal(report.items.length,1)
  assert.match(report.message.ja,/操作不可.*web-pr-7-abcdef12/)
  assert.deepEqual(x.actions,[])
})
test('remote identity confirms an unlisted workspace only on the paired host',async()=>{
  for(const correct of [true,false]){
    const x=fixture()
    x.job.repoId=x.job.id
    x.job.instance='12345678-1234-4234-8234-123456789014'
    x.host.active='identity:wt2:'+encodeURIComponent(correct?x.current.hostId:x.old.hostId)+':'+x.job.instance
    const warning=await openWorkspace(x.host,x.job,()=>true,false,async()=>{})
    assert.equal(!warning,correct)
  }
})

test('a listed identity for a different host or instance cannot be opened',async()=>{
  for(const wrong of ['host','instance',null]){
    const x=fixture()
    x.current.projectId=x.job.repoId=x.job.id
    x.job.instance='12345678-1234-4234-8234-123456789014'
    x.current.id='identity:wt2:'+encodeURIComponent(wrong==='host'?x.old.hostId:x.current.hostId)+':'+
      (wrong==='instance'?x.job.id:x.job.instance)
    const warning=await openWorkspace(x.host,x.job,()=>true,false,async()=>{})
    assert.equal(!!warning,!!wrong)
    assert.equal(x.actions.length,wrong?0:1)
  }
})
