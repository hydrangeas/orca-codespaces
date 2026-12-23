import {offerRemoval,removalCandidates} from './unregister.mjs'
import {setTimeout as delay} from 'node:timers/promises'

const runtime=id=>'runtime:'+encodeURIComponent(id)
const sameBranch=(a,b)=>!!a && a===b && b!=='ブランチ未取得'
const fallback='切り替えを確認できません。「ワークスペースを開く」から再試行できます。'
const uuid=/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i

// workspace.list can omit the host stamp. Only infer it from a unique project.
function belongs(w,p,projects){
  return w.projectId===p.id && (w.hostId===p.hostId ||
    (w.hostId==null && projects.filter(x=>x.id===p.id).length===1))
}
async function targetRow(host,job){
  const {workspaces,truncated}=await host.call('workspace.list')
  if(truncated)return
  const p={id:job.repoId,hostId:runtime(job.id)}
  let projects=[]
  if(workspaces.some(w=>w.projectId===p.id&&w.hostId==null)){
    const ps=await host.call('project.list')
    if(!ps.truncated&&ps.projects.some(x=>x.id===p.id&&x.hostId===p.hostId&&x.path===job.root&&x.kind==='git'))
      projects=ps.projects
  }
  const rows=workspaces.filter(w=>belongs(w,p,projects)&&w.kind==='worktree'&&w.path===job.root&&
    (!w.branch||job.target.branch==='ブランチ未取得'||sameBranch(w.branch,job.target.branch)))
  if(rows.length===1&&rows[0].id&&workspaces.filter(w=>w.id===rows[0].id).length===1)return rows[0]
}
function isTarget(job,row,id){
  if(!id)return false
  if(row)return row.id===id
  // Remote catalog may not yet be visible to the desktop worker.
  if(!uuid.test(job.repoId))return false
  if(id===job.repoId+'::'+job.root)return true
  return uuid.test(job.instance)&&id==='identity:wt2:'+encodeURIComponent(runtime(job.id))+':'+job.instance
}
async function selected(host){
  try{return (await host.call('workspace.readContext'))?.workspaceId}
  catch{return undefined}
}

// The server emits a navigation event. An accepted request can precede the
// desktop subscription, especially when resuming an existing Codespace.
export async function openWorkspace(host,job,live,automatic=true,pause=delay){
  if(!live())return
  const before=await selected(host)
  const waits=automatic?[700,1500,3000]:[0]
  for(const wait of waits){
    if(wait)await pause(wait)
    if(!live())return
    const row=await targetRow(host,job).catch(()=>null)
    const current=await selected(host)
    if(!live())return
    if(isTarget(job,row,current))return
    if(automatic&&current&&current!==before)return '選択先が変更されたため、自動切り替えを終了しました。'
    if(row){
      try{await host.call('workspace.open',{workspaceId:row.id})}catch{}
      await pause(350)
      if(!live())return
      const after=await selected(host)
      if(after===row.id)return
      if(automatic&&after&&after!==before)return fallback
    }
    if(!live())return
    if(uuid.test(job.repoId)&&job.link){
      const result=await job.link.read('focus '+job.repoId).catch(()=>null)
      if(!result)return fallback
      await pause(550)
      if(!live())return
      const resolved=row||await targetRow(host,job).catch(()=>null)
      const active=await selected(host)
      if(isTarget(job,resolved,active))return
      if(automatic&&active&&active!==before)return fallback
    }
  }
  return fallback
}

function legacyName(name,display){
  return typeof name==='string'&&name.startsWith(display+'-')&&/^[a-f0-9]{8}$/.test(name.slice(display.length+1))
}
// Missing keys and ambiguous keys must stay distinct for removal checks.
function uniqueBy(rows,key){
  const index=new Map()
  for(const row of rows){
    const id=key(row)
    index.set(id,index.has(id)?null:row)
  }
  return index
}
function catalog(ws,ps){
  return {
    workspaceHosts:new Set(ws.workspaces.map(w=>w.hostId)),
    byProject:uniqueBy(ws.workspaces,w=>w.projectId),
    byHost:uniqueBy(ps.projects,p=>p.hostId)
  }
}
function offlineHost(job,id,{workspaceHosts,byProject,byHost}){
  if(workspaceHosts.has(id))return false
  const p=byHost.get(id)
  if(p===undefined)return true
  return p!==null&&p.kind==='git'&&p.path===job.root&&p.id!==job.repoId&&!byProject.has(p.id)
}
async function stillOffline(host,job,id){
  const [ws,ps]=await Promise.all([host.call('workspace.list'),host.call('project.list')])
  if(ws.truncated||ps.truncated)return false
  return offlineHost(job,runtime(id),catalog(ws,ps))
}
// Compare the fields used by matching, including every endpoint for collision
// checks. Keep primitive values so in-place changes to a host response are visible.
const lastInspection=new WeakMap()
function inspectionKey(job,environments,ws,ps){
  const key=[job.id,job.port,job.state?.text,job.display,job.root,job.repoId,job.target?.branch,
    environments.length,ws.workspaces.length,ps.projects.length]
  for(const e of environments){
    key.push(e.id,e.name,e.pairingRevision??e.createdAt,!!e.source,!!e.orcadDeployment,
      !!e.sshAccess,!!e.connectionDependency,e.endpoints?.length)
    for(const route of e.endpoints??[])key.push(route.endpoint)
  }
  for(const w of ws.workspaces)key.push(w.projectId,w.hostId,w.name,w.path,w.kind,w.branch)
  for(const p of ps.projects)key.push(p.id,p.hostId,p.kind,p.path)
  return key
}

export async function inspectLegacy(host,job){
  const [{environments},ws,ps]=await Promise.all([
    job.call('environment','list'),host.call('workspace.list'),host.call('project.list')
  ])
  if(ws.truncated||ps.truncated)throw Error('partial')
  const key=inspectionKey(job,environments,ws,ps)
  let report=lastInspection.get(job)
  if(!report||key.length!==report.key.length||key.some((value,i)=>value!==report.key[i])){
    report={key,...matchLegacy(job,environments,ws,ps)}
    lastInspection.set(job,report)
  }
  const registrations=offerRemoval(job,report.candidates,id=>stillOffline(host,job,id))
  // Visibility can change without affecting the match. Always use the fresh flag.
  const items=report.items.map(({position,label,branch})=>{
    const p=ps.projects[position]
    return {hostId:p.hostId,projectId:p.id,hidden:p.hidden===true,label,branch}
  })
  return {items,registrations,message:report.message}
}

function matchLegacy(job,environments,ws,ps){
  const inventory=catalog(ws,ps)
  const projects=uniqueBy(ps.projects,p=>p.id)
  const saved=uniqueBy(environments,e=>e.id)
  const current=runtime(job.id)
  const items=[]
  const legacy=environments.filter(e=>e.id!==job.id&&uuid.test(e.id)&&legacyName(e.name,job.display))
  const unavailable=new Set(legacy.map(e=>runtime(e.id)))
  for(const [position,p] of ps.projects.entries()){
    if(p.kind!=='git'||p.path!==job.root||!p.id||p.id===job.repoId||p.hostId===current||
      !p.hostId?.startsWith('runtime:')||!uuid.test(p.hostId.slice(8)))continue
    const w=inventory.byProject.get(p.id)
    if(!w||projects.get(p.id)!==p||(w.hostId!=null&&w.hostId!==p.hostId)||
       w.kind!=='worktree'||w.path!==job.root||!sameBranch(w.branch,job.target.branch))continue
    const entry=saved.get(p.hostId.slice(8))
    if(entry===null||(entry&&!legacyName(entry.name,job.display)))continue
    const name=entry?.name
    if(w.name!==job.display&&(!name||w.name!==name))continue
    unavailable.delete(p.hostId)
    items.push({position,label:name||'登録なし · '+p.hostId.slice(8),branch:w.branch})
  }
  const offline=new Set([...unavailable].filter(id=>offlineHost(job,id,inventory)))
  const candidates=removalCandidates(job,environments,offline)
  const offered=new Set(candidates.map(r=>r.name))
  const blocked=legacy.filter(e=>!offered.has(e.name)&&unavailable.has(runtime(e.id))).map(e=>e.name)
  const notes=[]
  if(candidates.length)notes.push('登録解除の候補: '+candidates.length+' 件')
  if(items.length)notes.push('表示変更の候補: '+items.length+' 件')
  const emptyMessage=notes.length?'':'整理できる旧接続先はありません。'
  if(blocked.length)notes.push('照合できない旧登録（操作不可）: '+blocked.join('、'))
  return {items,candidates,message:emptyMessage+notes.join('。')}
}
export async function oldProjects(host,job){
  return (await inspectLegacy(host,job)).items
}

export async function changeVisibility(host,job,selection,live){
  const fresh=await oldProjects(host,job)
  const matches=fresh.filter(p=>p.hostId===selection.hostId&&p.projectId===selection.projectId&&
    p.hidden===selection.hidden&&p.label===selection.label&&p.branch===selection.branch)
  if(!live()||matches.length!==1)throw Error('stale')
  const {hostId,projectId,hidden}=matches[0]
  const result=await host.call('project.setHidden',{hostId,projectId,hidden:!hidden})
  if(result.hostId!==hostId||result.hidden!==!hidden)throw Error('visibility')
}
