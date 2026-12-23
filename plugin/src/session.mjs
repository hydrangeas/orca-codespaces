import {unregister} from './unregister.mjs'
import {openWorkspace,inspectLegacy,changeVisibility} from './desktop.mjs'
import {reviewKey} from './list.ts'
import {writeFile,readFile} from 'node:fs/promises'
import {cliCall} from './orca-cli.mjs'
import {join,dirname} from 'node:path'
import {deflateSync} from 'node:zlib'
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
    in_use:'この環境は別の接続で使用中です。切断してから再接続してください。',
    name_missing:'SSH とログインシェルのどちらからも CODESPACE_NAME を取得できません。',
    name_mismatch:'接続先の Codespace 名が、選択した環境と一致しません。',
    root_missing:'対象リポジトリのフォルダーが /workspaces にありません。',
    root_git:'Git で作業フォルダーを確認できません。所有者とアクセス権を確認してください。',
    root_mismatch:'Git のルートが対象フォルダーと一致しません。',
    git_missing:'Codespace で Git が見つかりません。',
    git_timeout:'Codespace の Git が時間内に応答しませんでした。',
    head_git:'Codespace の HEAD を取得できません。',
    head_mismatch:'Codespace の HEAD が PR の最新コミットと一致しません。',
    origin_git:'origin の取得に失敗しました。',
    origin_mismatch:'origin が対象リポジトリと異なるか、URL 形式がサポートされていません。',
    status_git:'未コミットの変更を確認できません。',
    untracked:'未追跡ファイルがあります。自動削除は行いません。',
    dirty:'追跡対象ファイル、ステージ、またはサブモジュールに変更があります。変更は保持されます。',
    checkout:'作業フォルダーの確認中に予期しないエラーが発生しました。',
    platform:'Linux x64 が必要です。',install:'Server の取得または検証に失敗しました。',serve:'Server の起動に失敗しました。'
  }
  return typeof code==='string'&&Object.hasOwn(errors,code)?'['+code+'] '+errors[code]:'リモート環境の検査に失敗しました。'
}

export function agentStatus(agents){
  const labels=new Map(Object.entries({
    existing:'導入済み',installed:'今回導入',storage:'空き容量と権限を確認',conflict:'既存の配置を確認',
    download:'取得に失敗',integrity:'ハッシュが一致しません',extract:'展開に失敗',verify:'起動確認に失敗',publish:'配置に失敗'
  }))
  const status=key=>labels.get(agents?.[key])??'未確認'
  return 'Codex '+status('codex')+' / Claude Code '+status('claude')
}

export function validateOffer(data,port,root) {
  const code=data?.pairingCode
  if(data?.projectRoot!==root || typeof code!=='string'||code.length>16384||!/^orca:\/\/pair\?code=[\w-]+$/.test(code)) throw Error('offer')
  const payload=JSON.parse(Buffer.from(code.split('=')[1],'base64url').toString())
  if(payload.endpoint!=='ws://127.0.0.1:'+port || payload.scope!=='runtime') throw Error('endpoint')
  return code
}

export function authStatus(auth){
  const labels=new Map([['in','認証済み'],['out','未認証']])
  const status=key=>labels.get(auth?.[key])??'未確認'
  return 'Codex '+status('codex')+' / Claude Code '+status('claude')
}

export function savedRegistration(list,label){
  const found=list.filter(e=>e.name===label)
  if(!found.length)return null
  const [entry]=found
  const port=Number(/^ws:\/\/127\.0\.0\.1:(\d+)$/.exec(entry.endpoints?.[0]?.endpoint)?.[1])
  if(found.length!==1||entry.endpoints?.length!==1||!port||port<1024||port>65535||
     !/^[a-z0-9-]{8,80}$/i.test(entry.id))throw Error('registration')
  return {id:entry.id,port}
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

export function transportArgs(config,alias,root,space,pr,port){
  const lines=config.split('\n')
  const proxy=lines[4].trim().slice('ProxyCommand '.length)
  const key=lines[2].trim().slice('IdentityFile '.length).replaceAll('"','')
  const user=lines[1].trim().slice(5)
  if (!/^\/workspaces\/[\w.-]+$/.test(root)||!/^orca-cs-\d+-\d+$/.test(alias)||
      !/^[\w-]+$/.test(space)||!/^[0-9a-f]{40}$/.test(pr.sha)||!/^[-\w]+\/[\w.-]+$/.test(pr.repository)) throw Error('invalid')
  const script=deflateSync(bootstrap).toString('base64')
  return ['-F','none','-T','-o','BatchMode=yes','-o','ExitOnForwardFailure=yes','-o','ConnectTimeout=30',
    '-o','ServerAliveInterval=15','-o','ServerAliveCountMax=3','-o','IdentitiesOnly=yes','-i',key,
    '-o','GlobalKnownHostsFile=none','-o','UpdateHostKeys=no',
    '-o','StrictHostKeyChecking=yes','-o','UserKnownHostsFile=~/.ssh/'+alias+'.review_known_hosts',
    '-o','ProxyCommand='+proxy,'-L','127.0.0.1:'+port+':127.0.0.1:'+port,'--',user+'@'+alias,
    "python3 -I -u -c 'import base64,zlib;exec(zlib.decompress(base64.b64decode(\""+script+"\")))' "+[root,space,pr.sha,pr.repository,port].join(' ')]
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
  const it=records(child)
  const ping=setInterval(()=>child.stdin.write('ping\n'),20000)
  const closed=new Promise(resolve=>{
    child.on('error',()=>child.stdout.destroy())
    child.once('close',()=>{clearInterval(ping);resolve();onExit()})
  })
  return {
    async read(check=false){
      if(typeof check==='string'&&/^focus [0-9a-f-]{36}$/.test(check))child.stdin.write(check+'\n')
      else if(check==='auth')child.stdin.write('auth\n')
      else if(check)child.stdin.write('check\n')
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
  if(!/^[a-z0-9-]{8,80}$/i.test(environment?.id)||environment.name!==label)throw Error('environment')
  const id=environment.id
  remember(id)
  const remote=(...args)=>call(...args,'--environment',id)
  // Check the existing remote over Orca's authenticated transport before reuse.
  const repos=saved?(await remote('repo','list')).repos:[]
  if(!repos.some(r=>r.path===root))await remote('repo','add','--path',root)
  const {worktrees}=await remote('worktree','ps')
  const row=worktrees.find(w=>w.worktreeId===w.repoId+'::'+root)
  if(!row)throw Error('workspace')
  const wt=['--worktree',row.worktreeId]
  await remote('worktree','set',...wt,'--display-name',display)
  await check()
  const result=await remote('worktree','activate',...wt)
  if(result.activated!==true||result.worktreeId!==row.worktreeId)throw Error('activation')
  rememberIdentity(row.identity?.instanceId)
  return row.repoId
}

export async function selectDesktop(host,job,live,automatic){
  if(job.focusing||job.checking)return '確認中です。少し待ってから、もう一度お試しください。'
  job.focusing=true
  try{
    return await openWorkspace(host,job,live,automatic)
  }catch{
    return '切り替えを確認できません。接続は維持されています。'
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
    job.state={phase:'busy',text:shutdown?'切断して停止中':'接続を終了中'}
    job.controller.abort()
    job.closing=(async()=>{
      let warning=''
      if(job.id&&!job.keep)try{await job.call('environment','rm','--environment',job.id)}catch{warning='Orca への登録状態を確認してください。'}
      await job.link?.close().catch(()=>{})
      if(shutdown){
        try{
          const t=job.target
          if(!await verifyTarget(shutdown.run,t,shutdown.signal))throw Error('target')
          const reply=JSON.parse(await shutdown.run(['api','--hostname','github.com','--method','POST',
            '/user/codespaces/'+t.name+'/stop','--jq','{id,name}']))
          if(reply.id!==t.id||reply.name!==t.name)throw Error('stop')
          job.state={phase:'busy',text:'停止を確認中'}
          for(let i=0;i<24;i++){
            const latest=await listSpaces(shutdown.run,t.account)
            const row=latest.value?.spaces.find(s=>s.id===t.id&&s.name===t.name)
            if(row?.state==='Shutdown')break
            if(!row||i===23)throw Error('timeout')
            await delay(5000)
          }
        }catch{warning+='切断しましたが、停止を確認できません。GitHub で稼働状況を確認してください。'}
      }
      if(current===job)job.state={phase:message||warning?'error':'idle',text:message+warning}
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
      if(!client.paths)fail('OpenSSH を確認してください。')
      job.call=deps.call||cliCall()
      const catalog=await job.call('environment','list')
      step('PR と既存の環境を確認中')
      const preview=await review(gh,{account,url,mode:'preview'},signal)
      if(preview.status!=='preview')fail(preview.message)
      const {existing,sha,repoId,display}=preview.plan
      const pr=await inspectPull(gh,url)
      const same=p=>p.open&&p.sameRepo&&p.sha===sha&&p.repoId===repoId
      if(!same(pr)||existing.length>1||(existing[0]?.id??null)!==spaceId)fail('PR または環境が変更されました。一覧を更新してください。')
      let name=existing[0]?.name
      if(!spaceId){
        step('専用環境を作成中')
        const created=await review(gh,{account,url,mode:'create',confirmed:true,sha,repoId},signal)
        if(created.status!=='submitted')fail(created.message)
        name=created.name
      }else if(existing[0].state==='Shutdown'){
        if(input.resume!==true)fail('環境が停止しました。「再開」を選択してください。')
        step('専用環境を再開中')
        if(!/^[a-z0-9-]+$/i.test(name)||!await matches(gh,account))throw Error()
        signal.throwIfAborted()
        await gh(['api','--hostname','github.com','--method','POST','/user/codespaces/'+name+'/start'])
      }
      step('Codespace の起動待ち')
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
      if(target?.state!=='Available')fail('起動待ちがタイムアウトしました。再作成せずに一覧を更新してください。')
      step('専用トンネルを準備中')
      const root='/workspaces/'+target.repo
      const full={...target,account}
      job.target=full
      job.alias=hostAlias(full)
      const label=job.alias+'-pr-'+pr.number
      step('Orca の既存登録を確認中')
      let saved
      try{saved=savedRegistration(catalog.environments??[],label)}
      catch{fail('Orca の登録先を照合できません。重複登録を避けるため、接続を中止しました。')}
      job.keep=!!saved
      const config=sshConfig(full,await gh(['codespace','ssh','--config','-c',name]),client.paths)
      step('SSH ホスト鍵を照合中')
      try{await (deps.pin||pinHost)(gh,client.paths,full)}
      catch{fail('SSH ホスト鍵を取得できないか、保存済みの鍵と一致しません。接続を中止しました。')}
      const port=await freePort(saved?.port).catch(()=>fail('専用ポートが使用中です。別の接続を終了してください。'))
      if(!await matches(gh,account)||!same(await inspectPull(gh,url)))throw Error()
      step('HEAD を照合し、Orca Server を準備中')
      job.link=(deps.channel||channel)(client.paths.ssh,transportArgs(config,hostAlias(full),root,name,pr,port),()=>{
        if(job.state.phase==='ready'){
          job.lost=true
          void close(job,'接続が切れました。GitHub で状態を確認してください。').then(()=>{
            if(current===job)deps.changed?.(job.sessionId)
          })
        }
        else job.controller.abort()
      })
      let data=await job.link.read()
      for(const tool of ['codex','claude']){
        if(data.progress!==tool)break
        step((tool==='codex'?'Codex':'Claude Code')+' を確認中（未導入の場合はインストール）')
        data=await job.link.read()
      }
      if(data.progress==='server'){
        step('Orca Server を起動中')
        data=await job.link.read()
      }
      if(data.failed)fail(remoteFailure(data.failed))
      const code=validateOffer(data,port,root)
      step('ペアリングしてワークスペースを登録中')

      job.repoId=await register((...args)=>{
        signal.throwIfAborted()
        return job.call(...args)
      },code,label,root,async()=>{
        step('最終照合中')
        const latest=await listSpaces(gh,account)
        if(!latest.value?.spaces.some(s=>s.id===target.id&&s.name===name&&s.state==='Available'&&s.owner===target.owner&&s.repo===target.repo)
        )fail('接続先の状態が変更されました。')
        const checked=await job.link.read(true)
        if(checked.failed)fail(remoteFailure(checked.failed))
        if(checked.verified!==sha||!same(await inspectPull(gh,url))||!await matches(gh,account))
          fail('PR の変更を検出しました。再確認してください。')
        signal.throwIfAborted()
      },id=>{job.id=id},'PR #'+pr.number+' · '+target.repo,saved,instance=>{job.instance=instance})
      job.root=root
      job.port=port
      job.display=display
      signal.throwIfAborted()
      job.keep=true
      job.nextAuth=Date.now()+30000
      job.state={phase:'ready',auth:authStatus(data.auth),text:label,sha:sha.slice(0,8),agents:agentStatus(data.agents)}
      if(deps.host){
        const live=()=>current===job&&job.state.phase==='ready'
        const warning=await selectDesktop(deps.host,job,live,true)
        if(live())job.state.warning=warning
      }
    }catch(e){
      const preflight=job.state.text==='Orca CLI を確認中'
      const reason=e.userText||'処理に失敗しました。'
      await close(job,job.cancelled?'':preflight?reason+' Codespace の作成・再開は行っていません。':
        job.state.text+' · '+reason.replace(/。$/, '')+'。GitHub で稼働状況を確認してください。')
    }
  }
  return {
    read,
    async desktop(input){
      const job=current
      const live=()=>job && job===current && job.state.phase==='ready' && job.sessionId===input.sessionId
      const error='接続先または一覧が変更されました。再確認してください。'
      if(!live()||job.editing)return {message:error}
      job.editing=true
      try{
        if(input.action==='unregister'){
          const result=await unregister(job,input.token,live)
          return live()?{...result,items:[]}: {message:error}
        }
        job.removalOffers=null
        if(input.action==='open'){
          const warning=await selectDesktop(deps.host,job,live,false)
          if(!live())return {message:error}
          job.state.warning=warning
          return {message:warning||'対象のワークスペースを選択しました。'}
        }
        if(input.action==='toggle')await changeVisibility(deps.host,job,input.item,live)
        const report=await inspectLegacy(deps.host,job)
        return live()?report:{message:error}
      }catch{return {message:'操作結果を確認できません。権限と接続状態を確認してから、一覧を再取得してください。'}}
      finally{job.editing=false}
    },
    async poll(){
      const job=current
      if(job?.state.phase==='ready'&&!job.focusing&&!job.checking&&Date.now()>=job.nextAuth){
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
      if(input.confirmed!==true||!(input.spaceId===null||Number.isSafeInteger(input.spaceId)&&input.spaceId>0))return {phase:'error',text:'確認が必要です。'}
      const job=current={sessionId:randomUUID(),state:{phase:'busy',text:'Orca CLI を確認中'},controller}
      const key=reviewKey(input.url)
      if(key)job.pr=key.repository+'#'+key.number
      if(input.spaceId)job.alias=hostAlias({account:input.account,id:input.spaceId})
      job.task=run(job,client,input)
      return read()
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
