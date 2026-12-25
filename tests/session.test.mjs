import {test} from 'node:test'
import assert from 'node:assert/strict'
import {setTimeout as delay} from 'node:timers/promises'
import {generateKeyPairSync} from 'node:crypto'
import {mkdtemp,rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {sessions,pinHost,validateOffer,register,transportArgs,savedRegistration} from '../src/session.mjs'
import {reviewHandler} from '../src/review.ts'
import {msg} from '../src/messages.ts'

const account={login:'me',id:7}, sha='a'.repeat(40), url='team/app#42'
const root='/workspaces/App'
const repoId='3c1c0d8b-3f2b-4888-835b-849cd6555937'
const instanceId='d04d0066-6428-44b0-8ecb-22e8b26d3427'
const worktreeId=repoId+'::'+root
const workspace={repoId,worktreeId,path:root,hostId:'local',
  identity:{executionHostId:'local',instanceId,key:'wt2:local:'+instanceId}}
const offer=(port,scope='runtime')=>({projectRoot:root,pairingCode:'orca://pair?code='+Buffer.from(JSON.stringify({scope,endpoint:'ws://127.0.0.1:'+port})).toString('base64url')})
test('rejects unexpected endpoints, scopes and folders',()=>{
  assert.throws(()=>validateOffer(offer(100),101,root))
  assert.throws(()=>validateOffer(offer(100,'other'),100,root))
  assert.throws(()=>validateOffer(offer(100),100,root+'x'))
})
test('host key pinned once, mismatch cannot overwrite',async()=>{
  const dir=await mkdtemp(join(tmpdir(),'pr-pin-'))
  const key=()=> 'ssh-ed25519 '+Buffer.concat([Buffer.from('0000000b7373682d6564323535313900000020','hex'),generateKeyPairSync('ed25519').publicKey.export({format:'der',type:'spki'}).subarray(-32)]).toString('base64')+' test'
  const pin=value=>pinHost(async()=>value,{key:join(dir,'test')},{account,id:1,name:'test'})
  try{
    const first=key()
    await pin(first)
    await assert.rejects(pin(key()))
    await pin(first)
    await assert.rejects(pin('garbage'))
  }finally{await rm(dir,{recursive:true,force:true})}
})
const existing=['saved','removed','replaced','changed-port','changed-revision','late-change','unexpected-offer','saved-mismatch']
// These add replies identify the new pairing but are unsafe for connecting.
// The list can either repeat the malformed route or return the correct one.
const badRoutes={
  'add missing endpoints':e=>({...e,endpoints:undefined}),
  'add wrong port':e=>{
    const port=e.endpoints[0].endpoint.endsWith(':39585')?39586:39585
    return {...e,endpoints:[{endpoint:'ws://127.0.0.1:'+port}]}
  },
  'add SSH route':e=>({...e,endpoints:[{...e.endpoints[0],kind:'ssh'}]}),
  'add managed source':e=>({...e,source:'managed'}),
  'add trailing slash':e=>({...e,endpoints:[{endpoint:e.endpoints[0].endpoint+'/'}]})
}
const uncertainAdds={
  'add reply lost':{timeout:true},
  'add missing ID':{reply:{id:undefined}},
  'add invalid ID':{reply:{id:'--danger'}},
  'add missing label':{reply:{name:undefined}},
  'add wrong label':{reply:{name:'other'}},
  'add replaced ID':{list:e=>[{...e,id:'bbbb-aaaa'}]},
  'add changed revision':{list:e=>[{...e,pairingRevision:2}]},
  'add duplicate label':{list:e=>[e,{...e,id:'bbbb-aaaa'}]},
  'add duplicate ID':{list:e=>[e,{...e,name:'other'}]},
  'add ambiguous selector':{list:e=>[e,{name:e.id,id:'bbbb-aaaa'}]},
  'add preexisting ID':{before:true},
  'add rollback list failed':{list:()=>{throw Error('timeout')}},
  'add rollback failed':{rm:()=>{throw Error('timeout')}},
  'add rollback wrong result':{rm:()=>({removed:{id:'bbbb-aaaa',name:'other'}})}
}
for(const mode of [...existing,...Object.keys(badRoutes),...Object.keys(uncertainAdds),'add valid recheck',
  'create','resume','reuse','shutdown','switched','external','lost','desktop',
  'dispose','changed','mismatch','cancel','no-cli','appeared','rollback-changed','unlink-unknown'])test('review session '+mode,async()=>{
  const saved=existing.includes(mode)
  const uncertain=uncertainAdds[mode]
  const mismatch=['mismatch','saved-mismatch','rollback-changed'].includes(mode)
  let state=mode==='create'?null:mode==='resume'?'Shutdown':'Available'
  const space={owner:account,id:17,name:'good-name',git_status:{ref:'feature'},display_name:'app-pr-42',repository:{id:11,owner:{login:'Team'},name:'App'}}
  const posts=[],calls=[],bindings=[]
  const paths={gh:'C:/Program Files/GitHub CLI/gh.exe',ssh:'ssh',key:'C:/Test/.ssh/codespaces.auto'}
  let args,exit,closed=0,unlinks=0
  const run=async a=>{
    if(a[0]==='codespace')return ['Host cs.good-name.feature','User codespace','ProxyCommand '+paths.gh+' cs ssh -c good-name --stdio -- -i '+paths.key,'UserKnownHostsFile=/dev/null','StrictHostKeyChecking no','LogLevel quiet','ControlMaster auto','IdentityFile '+paths.key].join('\n')
    if(a.includes('/user'))return JSON.stringify(account)
    if(a.includes('/user/codespaces/good-name'))return JSON.stringify({...space,state,id:mode==='switched'?18:17})
    if(a.includes('/user/codespaces/good-name/stop')){posts.push(a);state='Shutdown';return JSON.stringify(space)}
    if(a.includes('--slurp'))return JSON.stringify([{total_count:state?1:0,codespaces:state?[{...space,state}]:[]}])
    if(a.includes('/repos/team/app/pulls/42'))return JSON.stringify({number:42,base:{id:11,full_name:'Team/App',disabled:false,archived:false},head:11,sha,state:'open'})
    if(a.includes('POST')){posts.push(a);state='Available';return JSON.stringify(space)}
    throw Error()
  }
  const id='aaaa-bbbb'
  const label='orca-cs-7-17-pr-42'
  const entry=port=>({id,name:label,endpoints:[{endpoint:'ws://127.0.0.1:'+port}],pairingRevision:1})
  let environment=saved?entry(39585):null
  const flow=sessions(reviewHandler(),{bound:(...args)=>bindings.push(args),cli:'orca',host:mode==='desktop'?{call:async method=>method==='workspace.list'
    ?{workspaces:[{id:'one',hostId:'runtime:'+id,projectId:repoId,kind:'worktree',path:root,branch:'feature'}]}
    :{workspaceId:'one'}}:null,pin:async()=>{},channel:(_,a,onExit)=>{
    exit=onExit
    args=a
    if(mode==='removed')environment=null
    if(mode==='replaced')environment.id='bbbb-aaaa'
    if(mode==='appeared')environment=entry(39585)
    if(mode==='changed-port')environment=entry(39586)
    if(mode==='changed-revision')environment.pairingRevision++
    const response=saved&&mode!=='unexpected-offer'?{projectRoot:root,pairingCode:null}:offer(a.at(-1).split(' ').at(-1))
    const events=[{progress:'codex'},{progress:'claude'},{progress:'server'},{...response,auth:{claude:'in'},agents:{codex:'download',claude:'existing'}}]
    if(mode==='desktop'||mode==='unlink-unknown')events.at(-1).links=['claude','other','claude']
    return {read:async check=>{
      if(check==='unlink'){
        unlinks++
        if(mode==='unlink-unknown')throw Error('timeout')
        return {removed:true}
      }
      if(check&&['rollback-changed','late-change'].includes(mode))environment.pairingRevision++
      return check?{verified:mismatch?'no':sha}:events.shift()
    },close:async()=>{closed++}}
  },call:async(...a)=>{
    calls.push(a)
    if(mode==='no-cli')throw Error()
    if(a[1]==='list'&&a[0]==='environment'){
      if(!environment)return {environments:uncertain?.before?[{id,name:'other'}]:[]}
      return {environments:uncertain?.list?.(environment)??[{...environment}]}
    }
    if(a[1]==='list')return {repos:[{path:root}]}
    if(a[1]==='add'&&a[0]==='environment'){
      const port=args.at(-1).split(' ').at(-1)
      assert.deepEqual(a,['environment','add','--name',label,'--pairing-code',offer(port).pairingCode])
      environment=entry(port)
      if(uncertain?.timeout)throw Error('timeout')
      if(badRoutes[mode])environment=badRoutes[mode](environment)
      if(uncertain||mode==='add valid recheck')
        return {environment:{...environment,endpoints:undefined,...uncertain?.reply}}
      return {environment}
    }
    if(a[1]==='rm'&&a[0]==='environment'){
      if(uncertain?.rm)return uncertain.rm()
      environment=null
      return {removed:{id,name:label}}
    }
    if(a[1]==='activate')return {activated:true,worktreeId}
    if(a[1]==='ps')return {worktrees:[workspace]}
    return {}
  }})
  const start=()=>flow.start({run,paths},{account,url,workspaceId:'source',spaceId:mode==='changed'||!state?null:17,resume:mode==='resume',confirmed:true})
  start();start()
  if(mode==='cancel')await flow.stop()
  for(let n=0;n<100&&flow.read().phase==='busy';n++)await delay(5)
  assert.equal(posts.length,['create','resume'].includes(mode)?1:0)
  const success=['create','resume','reuse','shutdown','switched','external','lost','desktop','dispose','saved','unlink-unknown'].includes(mode)
  assert.equal(flow.read().phase,success?'ready':mode==='cancel'?'idle':'error',flow.read().text)
  assert.deepEqual(bindings,success?[[7,'source',url,{space:17,repoId:11}]]:[])
  if(success){
    assert.equal(flow.read().alias,'orca-cs-7-17')
    assert.equal(flow.read().pr,'team/app#42')
    assert.equal(flow.read().sha,sha.slice(0,8))
  }
  if(mode==='desktop'){
    const state=await flow.poll()
    assert.deepEqual(state,JSON.parse(JSON.stringify(state)))
    await flow.desktop({action:'open',sessionId:state.sessionId})
    assert.deepEqual(flow.read(),JSON.parse(JSON.stringify(flow.read())))
  }
  if(success)assert.deepEqual(flow.read().agents,{codex:'download',claude:'existing'})
  assert.equal(calls.some(a=>a[1]==='activate'),success)
  if(badRoutes[mode]||uncertain||mode==='add valid recheck'){
    assert.equal(closed,1)
    assert.deepEqual(calls.filter(a=>a[0]!=='environment'),[])
    assert.equal(calls.filter(a=>a[1]==='add').length,1)
    const remove=!uncertain||!!uncertain.rm
    assert.deepEqual(calls.filter(a=>a[1]==='rm'),remove?[['environment','rm','--environment',id]]:[])
    if(remove)assert.deepEqual(calls[calls.findIndex(a=>a[1]==='rm')-1],['environment','list'])
    for(const lang of ['en','ja'])
      assert.equal(flow.read().text[lang].includes(msg.checkRegistration[lang]),!!uncertain)
  }
  if(['removed','replaced','changed-port','changed-revision','appeared'].includes(mode)){
    assert.deepEqual(calls,[['environment','list'],['environment','list']])
    assert.equal(closed,1)
    assert.equal(posts.length,0)
  }
  if(mode==='late-change'){
    assert.deepEqual(calls.at(-1),['environment','list'])
    assert.ok(calls.some(a=>a[1]==='ps'))
    assert.equal(closed,1)
  }
  if(mode==='unexpected-offer'){
    assert.deepEqual(calls,[['environment','list']])
    assert.equal(closed,1)
  }
  if(success||mismatch){
    assert.deepEqual(args.slice(0,2),['-F','none'])
    assert.ok(args.includes('StrictHostKeyChecking=yes'))
    assert.match(args[args.indexOf('-L')+1],/^127\.0\.0\.1:\d+:127\.0\.0\.1:\d+$/)
    if(success)assert.equal(flow.read().auth.claude,'in')
    if(mode==='desktop'||mode==='unlink-unknown'){
      await flow.watching().task
      const state=flow.read()
      assert.equal(state.selecting,false)
      assert.deepEqual(state.links,['claude'])
      const remove={action:'unlink',sessionId:state.sessionId,confirmed:true}
      await flow.desktop({...remove,confirmed:false})
      await flow.desktop({...remove,sessionId:'stale'})
      assert.equal(unlinks,0)
      const job=flow.watching()
      job.checking=true
      await flow.desktop(remove)
      assert.equal(unlinks,0)
      assert.deepEqual(flow.read().links,['claude'])
      job.checking=false
      const result=await flow.desktop(remove)
      assert.match(result.message.en,mode==='desktop'?/Removed/:/Could not confirm/)
      await flow.desktop(remove)
      assert.equal(unlinks,1)
      assert.deepEqual(flow.read().links,[])
      assert.equal(flow.read().auth.claude,'unknown')
    }
    if(mode==='lost'){
      exit()
      await delay(1)
      assert.equal(flow.read().phase,'error')
      const job=flow.watching()
      await flow.observe(account,{spaces:[{id:17,name:space.name,state:'Available'}]},job)
      assert.equal(flow.read().phase,'error')
      await flow.observe(account,{spaces:[{id:17,name:space.name,state:'ShuttingDown'}]},job)
      assert.equal(flow.read().phase,'idle')
      assert.equal(posts.length,0)
    }else if(mode==='dispose'){
      await flow.dispose()
      assert.equal(flow.read().phase,'idle')
      assert.equal(posts.length,0)
    }else if(mode==='external'){
      const job=flow.watching()
      const snapshot={spaces:[{id:17,name:space.name,state:'Shutdown'}]}
      await flow.observe({id:8},snapshot,job)
      await flow.observe(account,snapshot,{})
      assert.equal(flow.read().phase,'ready')
      await flow.observe(account,snapshot,job)
      assert.equal(flow.read().phase,'idle')
      assert.equal(posts.length,0)
    }else if(mode==='shutdown'||mode==='switched'){
      const client={run,signal:new AbortController().signal}
      const {alias,sessionId}=flow.read()
      assert.equal(flow.shutdown(client,alias,'stale').phase,'ready')
      assert.equal(flow.shutdown(client,'other',sessionId).phase,'ready')
      flow.shutdown(client,alias,sessionId)
      flow.shutdown(client,alias,sessionId)
      for(let n=0;n<100&&flow.read().phase==='busy';n++)await delay(5)
      assert.equal(posts.length,mode==='shutdown'?1:0)
      assert.equal(flow.read().phase,mode==='shutdown'?'idle':'error')
      if(mode==='shutdown')assert.ok(posts[0].includes('/user/codespaces/good-name/stop'))
    }else await flow.stop()
    if(saved){
      assert.ok(!calls.some(a=>a[1]==='add'))
      assert.match(args.at(-1),/ reuse 39585$/)
    }
    assert.equal(closed,1)
    assert.equal(calls.some(a=>a[1]==='rm'),mode==='mismatch')
    for(const a of calls)if(a[0]!=='environment'||a[1]==='rm')assert.deepEqual(a.slice(-2),['--environment',id])
  }
})

test('refuse ambiguous or non-loopback saved registrations',async()=>{
  const row={name:'orca-cs-7-17-pr-42',id:'aaaa-bbbb',endpoints:[{endpoint:'ws://127.0.0.1:39585'}]}
  assert.throws(()=>savedRegistration([row,row],row.name))
  assert.throws(()=>savedRegistration([row,{...row,id:'bbbb-aaaa',name:'other'}],row.name))
  assert.throws(()=>savedRegistration([row,{id:'bbbb-aaaa',name:'other',endpoints:[{endpoint:'ws://localhost:39585/'}]}],row.name))
  assert.throws(()=>savedRegistration([row,{...row,endpoints:[],name:'other'}],row.name))
  assert.throws(()=>savedRegistration([{...row,endpoints:[{endpoint:'ws://remote:39585'}]}],row.name))
  assert.throws(()=>savedRegistration([{...row,endpoints:[]}],row.name))
  for(const change of [{id:['aaaa-bbbb']},{id:'--danger'},{sshAccess:{}},{pendingSshAccessOperation:{}},{connectionDependency:{}},
    {endpoints:[...row.endpoints,...row.endpoints]},{endpoints:[{...row.endpoints[0],kind:'ssh'}]},
    {endpoints:[{endpoint:'ws://127.0.0.1:039585'}]}])
    assert.throws(()=>savedRegistration([{...row,...change}],row.name))
  assert.throws(()=>savedRegistration([row,{name:row.id,id:'different'}],row.name))
  assert.equal(savedRegistration([row],'other'),null)
})

test('only the unique verified remote worktree can be named or activated',async()=>{
  const identity={...workspace.identity,executionHostId:'other'}
  for(const reply of [
    {truncated:true,worktrees:[workspace]}, {totalCount:2,worktrees:[workspace]}, {worktrees:[workspace,workspace]},
    ...[{identity},{identity:null},{hostId:'other'},{path:'/other'},{repoId:'invalid'},
      {identity:{...workspace.identity,key:'wrong'}}].map(change=>({worktrees:[{...workspace,...change}]}))
  ]){
    const calls=[]
    const call=async(...a)=>{
      calls.push(a[1])
      if(a[1]==='list')return {repos:[{path:root}]}
      if(a[1]==='ps')return reply
      throw Error()
    }
    await assert.rejects(register(call,null,'test',root,async()=>{},()=>{},'PR',{id:'aaaa-bbbb'}),/workspace/)
    assert.deepEqual(calls,['list','ps'])
  }
})

test('SSH bootstrap rejects path traversal, repository mismatch and invalid ports',()=>{
  const config='Host x\nUser x\nIdentityFile x\nx\nProxyCommand x'
  const command=(root,port)=>transportArgs(config,'orca-cs-1-2',root,'demo',{sha,repository:'team/app'},port)
  for(const bad of ['/workspaces/..','/workspaces/.','/workspaces/other','/workspaces/app;'])
    assert.throws(()=>command(bad,4000))
  for(const bad of [0,22,65536,4000.5,'4000 x'])assert.throws(()=>command(root,bad))
  const args=command(root,4000)
  for(const option of ['ForwardAgent=no','ForwardX11=no','StrictHostKeyChecking=yes'])
    assert.ok(args.includes(option))
  assert.match(args.at(-1),/ pair 4000$/)
})
