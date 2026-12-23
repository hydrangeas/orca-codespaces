import {randomUUID} from 'node:crypto'
import {createConnection} from 'node:net'

const uuid=/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/
const changed='登録内容または接続状態が変更されました。候補を再取得してください。'
const uncertain='登録解除の結果を確認できません。候補を再取得するか、設定の「リモート Orca サーバー」を確認してください。'

// A legacy registration points to an ephemeral SSH forward. A timeout or an
// unexpected error is not evidence that this tunnel has closed.
export function tunnelClosed(port){
  return new Promise(resolve=>{
    const socket=createConnection({host:'127.0.0.1',port})
    function done(closed){socket.destroy();resolve(closed)}
    socket.once('connect',()=>done(false))
    socket.once('error',error=>done(error.code==='ECONNREFUSED'))
    socket.setTimeout(1000,()=>done(false))
  })
}

function directory(job,all){
  if(!job.state?.text||!job.port)return
  const active=all.filter(x=>x.id===job.id||x.name===job.state.text)
  if(active.length!==1||active[0].id!==job.id||active[0].name!==job.state.text||
     active[0].endpoints?.[0]?.endpoint!=='ws://127.0.0.1:'+job.port)return
  const ids=new Map(),names=new Map(),endpoints=new Map()
  function record(index,key){
    index.set(key,(index.get(key)??0)+1)
  }
  for(const entry of all){
    record(ids,entry.id)
    record(names,entry.name)
    for(const route of entry.endpoints??[])record(endpoints,route.endpoint)
  }
  return {ids,names,endpoints}
}

function eligible(job,index,e){
  if(!index||!uuid.test(e.id)||e.id===job.id||!e.name?.startsWith(job.display+'-')||
     !/^[a-f0-9]{8}$/.test(e.name.slice(job.display.length+1))||
     e.source||e.orcadDeployment||e.sshAccess||e.connectionDependency||e.endpoints?.length!==1)return
  const endpoint=e.endpoints[0].endpoint
  const port=Number(/^ws:\/\/127\.0\.0\.1:([1-9]\d{3,4})$/.exec(endpoint)?.[1])
  if(!port||port<1024||port>65535||port===job.port)return
  if(index.ids.get(e.id)!==1||index.names.get(e.name)!==1||index.names.has(e.id)||
     index.endpoints.get(endpoint)!==1)return
  return {id:e.id,name:e.name,port,revision:e.pairingRevision??e.createdAt}
}

export function removalCandidates(job,all,unavailable){
  const candidates=[]
  if(!unavailable.size)return candidates
  const index=directory(job,all)
  for(const e of all){
    if(!unavailable.has('runtime:'+e.id))continue
    const candidate=eligible(job,index,e)
    if(candidate)candidates.push(candidate)
  }
  return candidates
}

// A repeated inspection always invalidates earlier handles, even for identical data.
export function offerRemoval(job,candidates,stillOffline){
  const offers=new Map()
  job.removalOffers=offers
  const registrations=[]
  for(const candidate of candidates){
    const token=randomUUID()
    offers.set(token,{candidate,stillOffline,expires:Date.now()+120000})
    registrations.push({token,name:candidate.name,port:candidate.port})
  }
  return registrations
}

// The panel can only return a single-use handle, never a CLI selector.
export async function unregister(job,token,live,closed=tunnelClosed){
  const offer=job.removalOffers?.get(token)
  job.removalOffers=null
  if(!offer||!live()||Date.now()>=offer.expires)return {message:changed}
  const {candidate}=offer
  if(!await offer.stillOffline(candidate.id)||!live())return {message:changed}
  if(!await closed(candidate.port))return {message:'旧ポートが未使用であることを確認できないため、登録を解除しませんでした。'}
  if(!live())return {message:changed}
  const {environments}=await job.call('environment','list')
  const entry=environments.find(e=>e.id===candidate.id)
  const current=entry&&eligible(job,directory(job,environments),entry)
  if(!current||current.name!==candidate.name||current.port!==candidate.port||
     current.revision!==candidate.revision||!live()||Date.now()>=offer.expires)return {message:changed}
  try{
    const {removed}=await job.call('environment','rm','--environment',candidate.id)
    if(removed?.id!==candidate.id||removed.name!==candidate.name)return {message:uncertain}
    const after=await job.call('environment','list')
    if(after.environments.some(e=>e.id===candidate.id||e.name===candidate.name)||
       !after.environments.some(e=>e.id===job.id&&e.name===job.state.text))return {message:uncertain}
    return {message:candidate.name+' の登録を解除しました。'}
  }catch{return {message:uncertain}}
}
