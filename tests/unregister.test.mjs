import test from 'node:test'
import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {createServer} from 'node:net'
import {inspectLegacy} from '../src/desktop.mjs'
import {unregister,tunnelClosed} from '../src/unregister.mjs'

function setup(){
  const make=(name,port)=>({name,id:randomUUID(),endpoints:[{endpoint:'ws://127.0.0.1:'+port}],pairingRevision:1})
  const active=make('orca-cs-12-34-pr-7',40100)
  const old=make('web-pr-7-abcdef12',40200)
  const environments=[active,old,make('other-host',45678),make('orca-cs-12-56',40300)]
  const removals=[]
  const job={display:'web-pr-7',id:active.id,port:40100,state:{text:active.name},root:'/workspaces/web',
    async call(...args){
      if(args[1]==='list')return {environments}
      removals.push(args)
      return {removed:environments.splice(1,1)[0]}
    }}
  const host={call:async()=>({projects:[],workspaces:[]})}
  const list=async()=>(await inspectLegacy(host,job)).registrations
  return {job,active,old,environments,removals,list,host}
}
const yes=()=>true
test('offline legacy registration only, one use by exact id, active retained',async()=>{
  const x=setup()
  const rows=await x.list()
  assert.equal(rows.length,1)
  const [row]=rows
  assert.equal(row.port,40200)
  assert.equal(row.name,x.old.name)
  assert.match((await unregister(x.job,row.token,yes,yes)).message.ja,/解除しました/)
  await unregister(x.job,row.token,yes,yes)
  assert.deepEqual(x.removals,[['environment','rm','--environment',x.old.id]])
  assert.equal(x.environments[0],x.active)
  assert.deepEqual(await x.list(),[])
})
test('no registration removal with invalid endpoint, wrong PR, managed or ambiguous server',async()=>{
  for(const mutate of [
    x=>x.old.endpoints[0].endpoint='ws://localhost:40200',
    x=>x.old.name='web-pr-77-aabbccdd', x=>x.old.id=x.active.id,
    x=>x.old.endpoints=x.active.endpoints,x=>x.old.sshAccess={},x=>x.old.orcadDeployment={},
    x=>x.environments.push({...x.old,id:randomUUID()}),x=>x.environments.shift(),
    x=>x.host.call=async()=>({projects:[],workspaces:[{hostId:'runtime:'+x.old.id}]})
  ]){
    const x=setup()
    mutate(x)
    assert.deepEqual(await x.list(),[])
  }
})
test('rejects stale, forged, expired and still listening targets',async()=>{
  for(const mutate of [x=>x.old.pairingRevision++,x=>x.old.name+='a',x=>x.old.id=randomUUID(),
    x=>x.old.endpoints[0].endpoint='ws://127.0.0.1:40201',x=>x.active.name='changed',
    x=>x.job.removalOffers.get(x.token).expires=0,x=>x.token=x.old.id,x=>x.live=()=>false,x=>x.closed=()=>false]){
    const x=setup()
    x.token=(await x.list())[0].token
    mutate(x)
    await unregister(x.job,x.token,x.live||yes,x.closed||yes)
    assert.deepEqual(x.removals,[])
  }
})
test('unknown removal outcome never reports success or retries',async()=>{
  const x=setup()
  const [row]=await x.list()
  const call=x.job.call
  x.job.call=async(...args)=>args[1]==='list'?call(...args):{removed:x.old}
  assert.match((await unregister(x.job,row.token,yes,yes)).message.ja,/確認できません/)
})
test('only refused loopback connections count as closed',async()=>{
  const server=createServer(socket=>socket.destroy())
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve))
  const {port}=server.address()
  try{assert.equal(await tunnelClosed(port),false)}
  finally{await new Promise(resolve=>server.close(resolve))}
  assert.equal(await tunnelClosed(port),true)
})
test('a workspace reappearing after confirmation prevents removal',async()=>{
  const x=setup()
  const [row]=await x.list()
  x.host.call=async()=>({projects:[],workspaces:[{hostId:'runtime:'+x.old.id}]})
  await unregister(x.job,row.token,yes,yes)
  assert.deepEqual(x.removals,[])
})
