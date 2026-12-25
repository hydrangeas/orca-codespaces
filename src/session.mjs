import { msg, prefixed, checkingTool, combine, preflightError, sessionError } from './messages.ts'
import {unregister} from './unregister.mjs'
import {validId,openWorkspace,inspectLegacy,changeVisibility} from './desktop.mjs'
import {dedicatedTo,reviewKey} from './list.ts'
import {writeFile,readFile} from 'node:fs/promises'
import {cliCall} from './orca-cli.mjs'
import {join,dirname} from 'node:path'
import {spawn} from 'node:child_process'
import {createServer} from 'node:net'
import {randomUUID} from 'node:crypto'
import {setTimeout as delay} from 'node:timers/promises'
import {bootstrap} from './server.mjs'
import {cliEnv} from './windows.mjs'
import {sshConfig, hostAlias, verifyTarget} from './connection.ts'
import {listSpaces, matches} from './github.ts'
import {inspectPull} from './review.ts'

export function remoteFailure(code){
  const errors={
    in_use:msg.inUse,
    name_missing:msg.nameMissing,
    name_mismatch:msg.nameMismatch,
    root_missing:msg.rootMissing,
    root_git:msg.rootGit,
    root_mismatch:msg.rootMismatch,
    git_missing:msg.gitMissing,
    git_timeout:msg.gitTimeout,
    head_git:msg.headGit,
    head_mismatch:msg.headMismatch,
    origin_git:msg.originGit,
    origin_mismatch:msg.originMismatch,
    status_git:msg.statusGit,
    untracked:msg.untracked,
    dirty:msg.dirty,
    checkout:msg.checkout,
    platform:msg.platform,install:msg.install,serve:msg.serve
  }
  return typeof code==='string'&&Object.hasOwn(errors,code)?prefixed('['+code+'] ',errors[code]):msg.remoteFailure
}

// Only expose known status codes. Remote data must never become a UI label.
function toolStatus(data, allowed) {
  const read = key => allowed.includes(data?.[key]) ? data[key] : 'unknown'
  return {codex:read('codex'),claude:read('claude')}
}

export function agentStatus(agents) {
  return toolStatus(agents, ['existing','installed','storage','conflict','download','integrity','extract','verify','publish'])
}

export function validateOffer(data,port,root) {
  const code=data?.pairingCode
  if(data?.projectRoot!==root || typeof code!=='string'||code.length>16384||!/^orca:\/\/pair\?code=[\w-]+$/.test(code)) throw Error('offer')
  const payload=JSON.parse(Buffer.from(code.split('=')[1],'base64url').toString())
  if(payload.endpoint!=='ws://127.0.0.1:'+port || payload.scope!=='runtime') throw Error('endpoint')
  return code
}

export function authStatus(auth) {
  return toolStatus(auth, ['in','out'])
}

function usesPort(entry,port){
  return entry.endpoints?.some(({endpoint})=>{
    // Other entries can use a trailing slash or another spelling of loopback.
    const url=URL.parse(endpoint)
    return url?.port===String(port)&&['127.0.0.1','localhost'].includes(url.hostname)
  })
}

const revisionOf=entry=>entry.pairingRevision??entry.createdAt

export function savedRegistration(list,label){
  const found=list.filter(e=>e.name===label)
  if(!found.length)return null
  const [entry]=found
  const route=entry.endpoints?.[0]
  const endpoint=route?.endpoint
  const port=Number(/^ws:\/\/127\.0\.0\.1:([1-9]\d{3,4})$/.exec(endpoint)?.[1])
  // A PR registration is a direct websocket. Never follow a managed or
  // SSH-dependent environment, or use an ambiguous CLI selector.
  if(found.length!==1||!Array.isArray(entry.endpoints)||entry.endpoints.length!==1||
     typeof endpoint!=='string'||!port||port<1024||port>65535||
     (route.kind!==undefined&&route.kind!=='websocket')||
     entry.source||entry.orcadDeployment||entry.sshAccess||entry.pendingSshAccessOperation||entry.connectionDependency||
     typeof entry.id!=='string'||!/^[a-z0-9][a-z0-9-]{7,79}$/i.test(entry.id)||
     list.some(e=>e.name===entry.id||e!==entry&&(e.id===entry.id||usesPort(e,port))))
    throw Error('registration')
  return {id:entry.id,port,revision:revisionOf(entry)}
}

async function recheck(call,label,expected,port){
  const {environments}=await call('environment','list')
  try{
    const fresh=savedRegistration(environments,label)
    if(fresh?.id!==expected?.id||fresh?.revision!==expected?.revision||
      (fresh?fresh.port!==port:environments.some(e=>usesPort(e,port))))throw Error('registration')
  }catch{throw Object.assign(Error(),{userText:msg.unknownRegistration})}
  return environments
}

async function rollbackPairing(call,{label,registration}){
  if(!registration)throw Error('unconfirmed pairing')
  const {id,port,revision}=registration
  if(port!==undefined){
    await recheck(call,label,registration,port)
  }else{
    // A malformed add reply can still identify a new pairing. Never connect
    // through that route. Only undo it by an unambiguous, freshly listed ID.
    const {environments}=await call('environment','list')
    const matches=environments.filter(e=>e.id===id||e.name===label||e.name===id)
    if(matches.length!==1||matches[0].id!==id||matches[0].name!==label||
       (revision!==undefined&&revisionOf(matches[0])!==revision))throw Error('changed pairing')
  }
  const {removed}=await call('environment','rm','--environment',id)
  if(removed?.id!==id||removed.name!==label)throw Error('unconfirmed removal')
}

async function freePort(preferred=0){
  const server=createServer()
  return new Promise((resolve,reject)=>{
    server.on('error',reject).listen(preferred,'127.0.0.1',()=>{
      const port=server.address().port
      server.close(()=>resolve(port))
    })
  })
}

// Anchor first use to the authenticated GitHub channel, then require the same key on every tunnel.
export async function pinHost(gh,paths,target){
  const alias=hostAlias(target)
  const raw=await gh(['codespace','ssh','-c',target.name,'--','-F','none','-i',paths.key,
    'cat /etc/ssh/ssh_host_ed25519_key.pub || cat /usr/local/etc/ssh/ssh_host_ed25519_key.pub'])
  const key=/^ssh-ed25519 (AAAA[A-Za-z0-9+/]{64})(?: [^\r\n]*)?$/.exec(raw.trim())?.[1]
  if(!key||!Buffer.from(key,'base64').subarray(0,19).equals(Buffer.from('0000000b7373682d6564323535313900000020','hex')))throw Error('host key')
  const file=join(dirname(paths.key),alias+'.review_known_hosts')
  const line=alias+' ssh-ed25519 '+key+'\n'
  try{await writeFile(file,line,{flag:'wx',mode:0o600})}
  catch(e){if(e.code!=='EEXIST'||await readFile(file,'utf8')!==line)throw Error('changed host key')}
}

export function transportArgs(config,alias,root,space,pr,port,reuse=false){
  const lines=config.split('\n')
  const proxy=lines[4].trim().slice('ProxyCommand '.length)
  const key=lines[2].trim().slice('IdentityFile '.length).replaceAll('"','')
  const user=lines[1].trim().slice(5)
  if (!/^\/workspaces\/(?!\.{1,2}$)[\w.-]+$/.test(root)||!/^orca-cs-\d+-\d+$/.test(alias)||
      !/^[\w-]+$/.test(space)||!/^[0-9a-f]{40}$/.test(pr.sha)||!/^[-\w]+\/[\w.-]+$/.test(pr.repository)||
      root.toLowerCase()!=='/workspaces/'+pr.repository.split('/')[1].toLowerCase()||
      !Number.isInteger(port)||port<1024||port>65535)throw Error('invalid')
  // Send readable source over SSH stdin. Keep the command within Windows limits
  // and leave the same channel open for verification and cancellation.
  const runner='/bin/bash --noprofile --norc -c \'IFS= read -r -d "" script && exec python3 -I -u -c "$script" "$@"\' orca'
  return ['-F','none','-T','-o','BatchMode=yes','-o','ExitOnForwardFailure=yes','-o','ConnectTimeout=30',
    '-o','ServerAliveInterval=15','-o','ServerAliveCountMax=3','-o','IdentitiesOnly=yes','-i',key,
    '-o','GlobalKnownHostsFile=none','-o','UpdateHostKeys=no','-o','ForwardAgent=no','-o','ForwardX11=no',
    '-o','StrictHostKeyChecking=yes','-o','UserKnownHostsFile=~/.ssh/'+alias+'.review_known_hosts',
    '-o','ProxyCommand='+proxy,'-L','127.0.0.1:'+port+':127.0.0.1:'+port,'--',user+'@'+alias,
    [runner,root,space,pr.sha,pr.repository,reuse?'reuse':'pair',port].join(' ')]
}

// Keep at most one partial JSON record. Pulling from stdout on demand also
// applies backpressure if the remote sends messages faster than we read them.
async function* records(child){
  const buffer=Buffer.alloc(64*1024)
  let used=0
  for await(const chunk of child.stdout){
    let start=0
    while(start<chunk.length){
      const newline=chunk.indexOf(10,start)
      const end=newline<0?chunk.length:newline
      if(used+end-start>buffer.length){
        child.kill()
        throw Error('ssh response too large')
      }
      used+=chunk.copy(buffer,used,start,end)
      if(newline<0)break
      yield buffer.toString('utf8',0,used)
      used=0
      start=end+1
    }
  }
  if(used)throw Error('incomplete ssh response')
}

export function channel(ssh,args,onExit){
  const child=spawn(ssh,args,{env:cliEnv(),windowsHide:true,stdio:['pipe','pipe','ignore']})
  child.stdin.on('error',()=>{})
  child.stdin.write(bootstrap+'\0')
  const it=records(child)
  const ping=setInterval(()=>child.stdin.write('ping\n'),20000)
  const closed=new Promise(resolve=>{
    child.on('error',()=>child.stdout.destroy())
    child.once('close',()=>{clearInterval(ping);resolve();onExit()})
  })
  return {
    async read(check=false){
      if(check==='auth')child.stdin.write('auth\n')
      else if(check==='unlink')child.stdin.write('unlink\n')
      else if(check===true)child.stdin.write('check\n')
      else if(check!==false)throw Error('unsupported request')
      let timer
      try{
        const line=await Promise.race([it.next(),new Promise((_,reject)=>{
          timer=setTimeout(()=>reject(Error('timeout')),check?25000:240000)
        })])
        if(line.done)throw Error('ssh')
        return JSON.parse(line.value)
      }finally{clearTimeout(timer)}
    },
    async close(){
      if(child.stdin.writableEnded)return closed
      clearInterval(ping)
      child.stdin.end('stop\n')
      const timer=setTimeout(()=>child.kill(),10000)
      await closed
      clearTimeout(timer)
    }
  }
}

export async function register(call,code,label,root,check,remember,display=label,saved=null,rememberIdentity=()=>{}){
  const environment=saved?{id:saved.id,name:label}:(await call('environment','add','--name',label,'--pairing-code',code)).environment
  if(typeof environment?.id!=='string'||!/^[a-z0-9][a-z0-9-]{7,79}$/i.test(environment.id)||environment.name!==label)throw Error('environment')
  const id=environment.id
  remember(id,environment)
  const remote=(...args)=>call(...args,'--environment',id)
  // Check the existing remote over Orca's authenticated transport before reuse.
  const repos=saved?(await remote('repo','list')).repos:[]
  if(!repos.some(r=>r.path===root))await remote('repo','add','--path',root)
  const {worktrees,truncated,totalCount}=await remote('worktree','ps')
  const rows=worktrees.filter(w=>w.path===root)
  const [row]=rows
  if(truncated||totalCount>worktrees.length||rows.length!==1||!validId(row.repoId)||
    row.hostId!=='local'||row.worktreeId!==row.repoId+'::'+root||
    row.identity?.executionHostId!=='local'||!validId(row.identity.instanceId)||
    row.identity.key!=='wt2:local:'+row.identity.instanceId)throw Error('workspace')
  const wt=['--worktree',row.worktreeId]
  await remote('worktree','set',...wt,'--display-name',display)
  await check()
  const result=await remote('worktree','activate',...wt)
  if(result.activated!==true||result.worktreeId!==row.worktreeId)throw Error('activation')
  rememberIdentity(row.identity.instanceId)
  return row.repoId
}

export async function selectDesktop(host,job,live,automatic){
  if(job.focusing||job.checking)return msg.checking
  job.focusing=true
  try{
    return await openWorkspace(host,job,live,automatic)
  }catch{
    return msg.switchUnknown
  }finally{job.focusing=false}
}

export function sessions(review, deps={}){
  let current=null
  const read=()=>{
    if(!current)return {phase:'idle',text:''}
    if(current.lost&&current.state.phase==='error')return {...current.state,sessionId:current.sessionId}
    if(!['busy','ready'].includes(current.state.phase))return current.state
    // Orca validates structured-clone output as JSON before delivering it.
    const response={...current.state,selecting:current.focusing===true,sessionId:current.sessionId,alias:current.alias,pr:current.pr}
    return Object.fromEntries(Object.entries(response).filter(([,value])=>value!==undefined))
  }
  async function close(job,message,shutdown){
    if(job.closing)return job.closing
    job.state={phase:'busy',ending:true,text:shutdown?msg.disconnectingAndStopping:msg.disconnecting}
    job.controller.abort()
    job.closing=(async()=>{
      let warning=''
      if(job.created)try{await rollbackPairing(job.call,job.created)}
      catch{warning=msg.checkRegistration}
      await job.link?.close().catch(()=>{})
      if(shutdown){
        try{
          const t=job.target
          if(!await verifyTarget(shutdown.run,t,shutdown.signal))throw Error('target')
          const reply=JSON.parse(await shutdown.run(['api','--hostname','github.com','--method','POST',
            '/user/codespaces/'+t.name+'/stop','--jq','{id,name}']))
          if(reply.id!==t.id||reply.name!==t.name)throw Error('stop')
          job.state={phase:'busy',ending:true,text:msg.checkingStop}
          for(let i=0;i<24;i++){
            const latest=await listSpaces(shutdown.run,t.account)
            const row=latest.value?.spaces.find(s=>s.id===t.id&&s.name===t.name)
            if(row?.state==='Shutdown')break
            if(!row||i===23)throw Error('timeout')
            await delay(5000)
          }
        }catch{warning=combine(warning,msg.stopUnconfirmed)}
      }
      if(current===job)job.state=message||warning
        ? {phase:'error',text:combine(message,warning)}
        : {phase:'idle',text:''}
    })()
    return job.closing
  }
  async function run(job,client,input){
    const {account,url,spaceId}=input
    const signal=job.controller.signal
    const step=text=>{signal.throwIfAborted();job.state={phase:'busy',text}}
    const fail=text=>{throw Object.assign(Error(),{userText:text})}
    const gh=client.run
    try{
      if(!client.paths)fail(msg.checkSsh)
      job.call=deps.call||cliCall()
      const catalog=await job.call('environment','list')
      step(msg.checkingPr)
      const preview=await review(gh,{account,url,mode:'preview'},signal)
      if(preview.status!=='preview')fail(preview.message)
      const {existing,sha,repoId,display}=preview.plan
      const pr=await inspectPull(gh,url)
      const same=p=>p.open&&p.sameRepo&&p.sha===sha&&p.repoId===repoId
      if(!same(pr)||existing.length>1||(existing[0]?.id??null)!==spaceId)fail(msg.prOrSpaceChanged)
      let name=existing[0]?.name
      if(!spaceId){
        step(msg.creating)
        const created=await review(gh,{account,url,mode:'create',confirmed:true,sha,repoId},signal)
        if(created.status!=='submitted')fail(created.message)
        name=created.name
      }else if(existing[0].state==='Shutdown'){
        if(input.resume!==true)fail(msg.stopped)
        step(msg.resuming)
        if(!/^[a-z0-9-]+$/i.test(name)||!await matches(gh,account))throw Error()
        signal.throwIfAborted()
        await gh(['api','--hostname','github.com','--method','POST','/user/codespaces/'+name+'/start'])
      }
      step(msg.starting)
      let target
      for(let i=0;i<60;i++){
        signal.throwIfAborted()
        const result=await listSpaces(gh,account)
        if(result.error)fail(result.error)
        target=result.value.spaces.find(s=>s.name===name&&(!spaceId||s.id===spaceId)&&
          (s.owner+'/'+s.repo).toLowerCase()===pr.repository)
        if(target?.state==='Available')break
        if(['Failed','Deleted','Unavailable'].includes(target?.state))throw Error()
        await delay(5000,null,{signal})
      }
      if(target?.state!=='Available')fail(msg.startTimeout)
      step(msg.tunnel)
      const root='/workspaces/'+target.repo
      const full={...target,account}
      job.target=full
      job.alias=hostAlias(full)
      const label=job.alias+'-pr-'+pr.number
      step(msg.checkingRegistration)
      let saved
      try{saved=savedRegistration(catalog.environments,label)}
      catch{fail(msg.unknownRegistration)}
      const config=sshConfig(full,await gh(['codespace','ssh','--config','-c',name]),client.paths)
      step(msg.hostKey)
      try{await (deps.pin||pinHost)(gh,client.paths,full)}
      catch{fail(msg.hostKeyFailed)}
      const port=await freePort(saved?.port).catch(()=>fail(msg.portBusy))
      if(!saved&&catalog.environments.some(e=>usesPort(e,port)))fail(msg.portBusy)
      if(!await matches(gh,account)||!same(await inspectPull(gh,url)))throw Error()
      step(msg.preparingServer)
      job.link=(deps.channel||channel)(client.paths.ssh,transportArgs(config,hostAlias(full),root,name,pr,port,!!saved),()=>{
        if(job.state.phase==='ready'){
          job.lost=true
          void close(job,msg.disconnected).then(()=>{
            if(current===job)deps.changed?.(job.sessionId)
          })
        }
        else job.controller.abort()
      })
      let data=await job.link.read()
      for(const tool of ['codex','claude']){
        if(data.progress!==tool)break
        step(checkingTool(tool==='codex'?'Codex':'Claude Code'))
        data=await job.link.read()
      }
      if(data.progress==='server'){
        step(msg.startingServer)
        data=await job.link.read()
      }
      if(data.failed)fail(remoteFailure(data.failed))
      if(saved&&(data.projectRoot!==root||data.pairingCode!==null))throw Error('reuse')
      const code=saved?null:validateOffer(data,port,root)
      step(msg.checkingRegistration)
      // Provisioning may have taken minutes. Also recheck absence before
      // pairing so a concurrently created entry is never silently replaced.
      const environments=await recheck(job.call,label,saved,port)
      step(saved?msg.reconnecting:msg.pairing)
      // Even a missing or unreadable add result needs a registration warning.
      if(!saved)job.created={label}
      job.repoId=await register((...args)=>{
        signal.throwIfAborted()
        return job.call(...args)
      },code,label,root,async()=>{
        step(msg.finalCheck)
        const latest=await listSpaces(gh,account)
        if(!latest.value?.spaces.some(s=>s.id===target.id&&s.name===name&&s.state==='Available'&&s.owner===target.owner&&s.repo===target.repo)
        )fail(msg.destinationChanged)
        const checked=await job.link.read(true)
        if(checked.failed)fail(remoteFailure(checked.failed))
        if(checked.verified!==sha||!same(await inspectPull(gh,url))||!await matches(gh,account))
          fail(msg.prChanged)
        signal.throwIfAborted()
        await recheck(job.call,label,saved??job.created.registration,port)
      },(id,entry)=>{
        if(!saved){
          if(environments.some(e=>e.id===id||e.name===id)||id===label)fail(msg.unknownRegistration)
          job.created.registration={id,revision:revisionOf(entry)}
          let registration
          try{registration=savedRegistration([...environments,entry],label)}
          catch{fail(msg.unknownRegistration)}
          if(registration.port!==port)fail(msg.unknownRegistration)
          job.created.registration=registration
        }
        job.id=id
      },'PR #'+pr.number+' · '+target.repo,saved,instance=>{job.instance=instance})
      job.root=root
      job.port=port
      job.display=display
      signal.throwIfAborted()
      if(input.workspaceId && deps.bound && dedicatedTo(target,job.pr) && target.repoId===repoId){
        await deps.bound(account.id,input.workspaceId,job.pr,{space:target.id,repoId})
        signal.throwIfAborted()
      }
      job.created=null
      job.nextAuth=Date.now()+30000
      job.state={phase:'ready',auth:authStatus(data.auth),text:label,sha:sha.slice(0,8),agents:agentStatus(data.agents)}
      if(Array.isArray(data.links))job.state.links=['codex','claude'].filter(tool=>data.links.includes(tool))
      if(deps.host){
        const live=()=>current===job&&job.state.phase==='ready'
        const warning=await selectDesktop(deps.host,job,live,true)
        if(live())job.state.warning=warning
      }
    }catch(e){
      const preflight=job.state.text===msg.checkingCli
      const reason=e.userText||msg.operationFailed
      await close(job,job.cancelled?'':preflight?preflightError(reason):sessionError(job.state.text,reason))
    }
  }
  return {
    read,
    async desktop(input){
      const job=current
      const live=()=>job && job===current && job.state.phase==='ready' && job.sessionId===input.sessionId
      const error=msg.refreshTarget
      if(!live()||job.editing)return {message:error}
      job.editing=true
      try{
        if(input.action==='unlink'){
          const links=job.state.links
          if(input.confirmed!==true||!links?.length)return {message:error}
          if(job.checking||job.focusing)return {message:msg.checking}
          const result=await job.link.read('unlink').catch(()=>null)
          if(!live())return {message:error}
          job.state.links=[]
          for(const tool of links){
            job.state.agents[tool]='unknown'
            job.state.auth[tool]='unknown'
          }
          return {message:result?.removed===true?msg.linksRemoved:msg.unlinkUnknown}
        }
        if(input.action==='unregister'){
          const result=await unregister(job,input.token,live)
          return live()?{...result,items:[]}: {message:error}
        }
        job.removalOffers=null
        if(input.action==='open'){
          const warning=await selectDesktop(deps.host,job,live,false)
          if(!live())return {message:error}
          job.state.warning=warning
          return {message:warning||msg.selected}
        }
        if(input.action==='toggle')await changeVisibility(deps.host,job,input.item,live)
        const report=await inspectLegacy(deps.host,job)
        return live()?report:{message:error}
      }catch{return {message:msg.resultUnknown}}
      finally{job.editing=false}
    },
    async poll(){
      const job=current
      if(job?.state.phase==='ready'&&!job.focusing&&!job.editing&&!job.checking&&Date.now()>=job.nextAuth){
        job.checking=true
        await job.link.read('auth').then(data=>{
          if(job.state.phase==='ready')job.state.auth=authStatus(data.auth)
        }).catch(()=>{
          if(job.state.phase==='ready')job.state.auth=authStatus()
        }).finally(()=>{job.checking=false;job.nextAuth=Date.now()+25000})
      }
      return read()
    },
    async observe(account,snapshot,expected){
      const job=current
      if(!job||job!==expected||job.target.account.id!==account.id)return
      const t=job.target
      const row=snapshot.spaces.find(s=>s.id===t.id&&s.name===t.name)
      if(row && !['Shutdown','ShuttingDown','Deleted'].includes(row.state))return
      if(job.state.phase==='ready')await close(job,'')
      if(job.lost && job.state.phase==='error')job.state={phase:'idle',text:''}
      if(current===job && job.state.phase==='idle')deps.changed?.(job.sessionId)
    },
    watching(){return current?.state.phase==='ready'||(current?.lost&&current.state.phase==='error')?current:null},
    shutdown(client,alias,sessionId){
      const job=current
      if(job?.state.phase==='ready'&&alias===job.alias&&sessionId===job.sessionId)
        void close(job,'',client)
      return read()
    },
    start(client,input,controller=new AbortController()){
      if(['busy','ready'].includes(read().phase))return read()
      if(input.confirmed!==true||!(input.spaceId===null||Number.isSafeInteger(input.spaceId)&&input.spaceId>0))return {phase:'error',text:msg.confirmRequired}
      const job=current={sessionId:randomUUID(),state:{phase:'busy',text:msg.checkingCli},controller}
      const key=reviewKey(input.url)
      if(key)job.pr=key.repository+'#'+key.number
      if(input.spaceId)job.alias=hostAlias({account:input.account,id:input.spaceId})
      job.task=run(job,client,input)
      return read()
    },
    async dispose(){
      const job=current
      await this.stop()
      await job?.task
      await job?.closing
    },
    async stop(){
      const job=current
      if(!job)return read()
      if(job.state.phase==='error'){current=null;return read()}
      if(job.state.phase==='busy'){
        job.cancelled=true
        job.controller.abort()
        job.link?.close().catch(()=>{})
        return read()
      }
      await close(job,'')
      if(current===job&&job.state.phase!=='error')current=null
      return read()
    }
  }
}
