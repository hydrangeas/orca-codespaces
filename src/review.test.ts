import { assert, mockHost, mount, test } from 'orca/testing'
import * as panel from './panel'
import { sample } from './list'
import { ja } from './ui'

for (const reuse of ['','Shutdown','Available']) test('PR single action, reuse=' + reuse, async () => {
  const account = { id: 17, login: 'demo' }
  const url = 'https://github.com/team/web/pull/2'
  const data=sample()
  if(reuse)data.spaces.push({id:30,owner:'team',repo:'web',pr:2,state:reuse,name:'example',branch:'feature'})
  const calls: string[] = []
  const host = mockHost({ requests: {
    'github.check': { value: { account, scope: 'present' as const, others: [], ssh: true, api: '1.10' } },
    'github.list': { value:data },
    'tunnel.overview': { configured: [], trusted: [], routes: [], session: null, unavailable: false },
    'review.session': request => {
      if(request.mode==='read')return {phase:'ready',text:'team-web-abc',pr:'team/web#2',alias:'orca-cs-17-30',sha:'01234567',agents:{codex:'installed',claude:'existing'}}
      calls.push(request.mode)
      if(request.mode==='stop')return {phase:'idle',text:''}
      assert.deepEqual(request,{mode:'start',account,url,spaceId:reuse?30:null,resume:reuse==='Shutdown',confirmed:true})
      return {phase:'ready',text:'team-web-abc',pr:'team/web#2',alias:'orca-cs-17-30',sha:'01234567',agents:{codex:'installed',claude:'existing'}}
    }
  } })
  const view = await mount(panel, { locale: 'ja-JP', host })
  try {
    await view.press({ text: 'GitHub から取得' })
    const beforeTyping = structuredClone(view.persisted)
    await view.type({ label: 'PR の URL' }, url)
    assert.equal(view.valueOf({label:'検索'}),'')
    assert.ok(view.find({label:'maple'}))
    assert.deepEqual(view.persisted, beforeTyping)
    assert.ok(JSON.stringify(view.tree()).includes(ja.installTools))
    assert.equal(calls.length,0)
    await view.press({text:reuse==='Available'?'接続':reuse?'再開して接続':'作成して接続'})
    assert.deepEqual(calls,['start'])
    assert.equal(view.find({text:'ターミナルでログイン'}),null)
    await view.toggle({label:'接続の詳細'})
    assert.ok(view.find({text:'Codex: 導入済み'}))
    if(reuse)assert.ok(view.find({text:'接続中 · feature'}))
    assert.ok(view.find({label:'maple'}))
    assert.ok(view.find({text:'接続中 · 01234567'}))
    assert.ok(view.find({text:'自分へのレビュー依頼を取得'}))
    assert.equal(view.valueOf({label:'PR の URL'}),'')
    await view.type({label:'検索'},'maple')
    assert.ok(view.find({label:'maple'}))
    assert.equal(view.find({label:'cedar'}),null)
    await view.select({type:'Tabs'},'attention')
    assert.ok(view.find({text:'切断'}))
    await view.press({text:'切断'})
    assert.equal(view.valueOf({label:'検索'}),'maple')
    assert.equal(view.find({text:'切断'}),null)
    await view.select({type:'Tabs'},'all')
    await view.type({label:'検索'},'',{replace:true})
    assert.ok(view.find({label:'cedar'}))
    if(reuse)assert.ok(view.find({text:'example'}))
    assert.deepEqual(calls,['start','stop'])
    assert.deepEqual(view.errors,[])
    assert.deepEqual(view.warnings,[])
  } finally {await view.unmount()}
})

test('review inbox loads without provisioning and starts with one explicit press', async () => {
  const account = { id: 17, login: 'demo' }
  const url = 'https://github.com/team/web/pull/2'
  const host = mockHost({requests:{
    'github.check': {value:{account,scope:'present' as const, others:[],ssh:true,api:'1.10'}},
    'github.list': {value:sample()},
    'tunnel.overview': {configured:[],trusted:[],routes:[],session:null,unavailable:false},
    'review.session':()=>({phase:'ready',text:'team-web-abc',pr:'team/web#2',alias:'orca-cs-17-30',sha:'01234567'}),
    'github.requests': {value:{urls:[url], total:1}}
  }})
  const view = await mount(panel,{ locale: 'ja-JP', host})
  try {
    await view.press({text:'GitHub から取得'})
    await view.press({text:'自分へのレビュー依頼を取得'})
    assert.ok(JSON.stringify(view.tree()).includes(ja.installTools))
    await view.press({text:'team/web#2 · 作成して接続'})
    assert.ok(view.find({text:'team/web#2'}))
    assert.ok(view.find({text:'切断'}))
    assert.deepEqual(view.errors,[])
    assert.deepEqual(view.warnings,[])
  } finally {await view.unmount()}
})

test('old PR search clears on startup, active row and agents restore by account and ID',async()=>{
  const account={id:17,login:'demo'}
  const url='https://github.com/team/web/pull/2'
  const calls:string[]=[]
  const host=mockHost({requests:{
    'github.check':{value:{account,scope:'present' as const,others:[],ssh:true,api:'1.10'}},
    'github.list':{value:sample()},
    'tunnel.overview':{configured:[],trusted:[],routes:[],session:null,unavailable:false},
    'review.session':req=>{
      calls.push(req.mode)
      return req.mode==='read'?{phase:'ready',alias:'orca-cs-17-2',pr:'orchard/api#24',text:'api-pr-24',agents:{codex:'existing',claude:'existing'}}:{phase:'idle',text:''}
    }
  }})
  const view=await mount(panel,{ locale: 'ja-JP', host,persisted:{plugin:{accountId:17,search:url}}})
  try{
    assert.deepEqual(calls,['read'])
    assert.equal(view.valueOf({label:'検索'}),'')
    assert.equal(view.valueOf({label:'PR の URL'}),'')
    assert.ok(view.find({label:'cedar'}))
    // The connected environment stays in the list, without a second set of controls.
    assert.ok(view.find({text:'接続中 · fix/session'}))
    assert.equal(view.find({label:'maple'}),null)
    await view.press({text:'切断'})
    assert.ok(view.find({label:'maple'}))
    assert.ok(view.find({text:'自分へのレビュー依頼を取得'}))
    assert.equal(view.persisted.plugin.search, '')
    assert.deepEqual(view.errors,[])
    assert.deepEqual(view.warnings,[])
  }finally{await view.unmount()}
})

for(const state of ['Shutdown','Available'])test('dedicated PR row connects directly and stops '+state,async()=>{
  const account={id:17,login:'demo'}
  const data=sample()
  data.spaces.push({owner:'team',repo:'web',display:'web-pr-7',name:'pr-seven',branch:'feature',id:87,state})
  const calls:unknown[]=[]
  const copied:string[]=[]
  const host=mockHost({requests:{
    'github.check':{value:{account,scope:'present' as const,others:[],ssh:true,api:'1.10'}},
    'github.list':{value:data},
    'command.copy':req=>{copied.push(req.action);return true},
    'review.desktop':req=>{
      calls.push(req.action)
      if(req.action==='open')return {message:{en:'Opened',ja:'開きました'}}
      return {message:{en:'',ja:''},registrations:[{name:'web-pr-7-12345678',port:40200,token:'opaque'}],items:[{label:'web-pr-7-aabbccdd',hostId:'runtime:old',projectId:'old',branch:'feature',hidden:false}]}
    },
    'tunnel.overview':{configured:['orca-cs-17-87'],trusted:[],routes:[],session:null,unavailable:false},
    'review.session':req=>{
      if(req.mode!=='read')calls.push(req)
      if(req.mode==='shutdown')return {phase:'idle',text:''}
      return {phase:'ready',text:'review',pr:'team/web#7',alias:'orca-cs-17-87',sessionId:'first',auth:{codex:'in',claude:'out'}}
    }
  }})
  const view=await mount(panel,{ locale: 'ja-JP', host})
  try{
    await view.press({text:'GitHub から取得'})
    assert.ok(view.find({text:'team/web#7'}))
    assert.ok(view.find({text:ja.risk+ja.installTools}))
    assert.deepEqual(calls,[])
    assert.equal(view.find({text:'初回接続を確認'}),null)
    await view.press({text:state==='Shutdown'?'再開して接続':'接続'})
    assert.deepEqual(calls,[{mode:'start',account,url:'team/web#7',spaceId:87,resume:state==='Shutdown',confirmed:true}])
    assert.ok(view.find({text:'ターミナルでログイン'}))
    assert.ok(view.find({text:'claude auth login'}))
    assert.equal(view.find({text:'codex login --device-auth'}),null)
    await view.press({label:'Claude Code: 認証コマンドをコピー'})
    assert.deepEqual(copied,['claude'])
    assert.equal(view.find({text:'旧接続先を整理'}),null)
    await view.toggle({label:'接続の詳細'})
    assert.ok(view.find({text:'Codex: ログイン済み'}))
    assert.ok(view.find({text:'Claude Code: 未ログイン'}))
    await view.press({text:'ワークスペースを開く'})
    await view.press({text:'旧接続先を整理'})
    await view.press({text:'非表示を確認'})
    assert.deepEqual(calls.slice(1),['open','list'])
    await view.press({text:'キャンセル'})
    await view.press({text:'非表示を確認'})
    await view.press({text:'非表示にする'})
    assert.deepEqual(calls.splice(1),['open','list','toggle'])
    await view.press({text:'登録解除を確認'})
    await view.press({text:'キャンセル'})
    assert.equal(calls.length,1)
    await view.press({text:'登録解除を確認'})
    await view.press({text:'この登録を解除する'})
    assert.deepEqual(calls.splice(1),['unregister'])
    await view.press({text:'切断して停止'})
    assert.deepEqual(calls[1],{mode:'shutdown',alias:'orca-cs-17-87',sessionId:'first'})
    assert.equal(view.find({text:'切断'}),null)
    assert.deepEqual(view.errors,[])
    assert.deepEqual(view.warnings,[])
  }finally{await view.unmount()}
})

test('external stop event refreshes only the current session and shows resume without a POST',async()=>{
  const data=sample()
  const space={owner:'team',repo:'web',display:'web-pr-7',name:'pr-seven',branch:'feature',id:87,state:'Available'}
  data.spaces.push(space)
  let connected=true
  const actions:string[]=[]
  const host=mockHost({requests:{
    'github.check':{value:{account:{id:17,login:'demo'},scope:'present' as const,others:[],ssh:true,api:'1.10'}},
    'github.list':()=>({value:data}),
    'tunnel.overview':{configured:[],trusted:[],routes:[],session:null,unavailable:false},
    'review.session':req=>{
      actions.push(req.mode)
      return connected?{phase:'ready',text:'review',pr:'team/web#7',alias:'orca-cs-17-87',sessionId:'current'}:{phase:'idle',text:''}
    }
  }})
  const view=await mount(panel,{ locale: 'ja-JP', host,persisted:{plugin:{accountId:17}}})
  try{
    assert.ok(view.find({text:'切断して停止'}))
    connected=false
    space.state='Shutdown'
    await view.post('review.closed','previous')
    assert.ok(view.find({text:'切断して停止'}))
    await view.post('review.closed','current')
    assert.ok(view.find({text:'再開して接続'}))
    assert.equal(view.find({text:'切断して停止'}),null)
    assert.deepEqual(actions,['read','read'])
    assert.deepEqual(view.errors,[])
  }finally{await view.unmount()}
})

test('the only Codespace stays in every matching tab while connected',async()=>{
  const space={owner:'team',repo:'web',display:'web-pr-7',name:'pr-seven',branch:'feature',id:87,state:'Available'}
  const host=mockHost({requests:{
    'github.check':{value:{account:{id:17,login:'demo'},scope:'present' as const,others:[],ssh:true,api:'1.10'}},
    'github.list':{value:{now:sample().now,spaces:[space]}},
    'tunnel.overview':{configured:[],trusted:[],routes:[],session:null,unavailable:false},
    'review.session':{phase:'ready',text:'web-pr-7',pr:'team/web#7',alias:'orca-cs-17-87',sessionId:'current'}
  }})
  const view=await mount(panel,{locale:'ja-JP',host,persisted:{plugin:{accountId:17}}})
  try{
    assert.ok(view.find({text:'接続中 · feature'}))
    await view.select({type:'Tabs'},'running')
    assert.ok(view.find({text:'接続中 · feature'}))
    await view.select({type:'Tabs'},'attention')
    assert.equal(view.find({text:'接続中 · feature'}),null)
    assert.ok(view.find({text:'条件に一致する環境はありません。'}))
    assert.deepEqual(view.errors,[])
    assert.deepEqual(view.warnings,[])
  }finally{await view.unmount()}
})

test('the focused workspace supplies its PR URL without connecting or replacing input',async()=>{
  const urls:Record<string,string|null>={a:'https://github.com/team/web/pull/2',b:'https://github.com/team/web/pull/3',c:null}
  const modes:string[]=[]
  let ready=false
  const host=mockHost({requests:{
    'github.check':{value:{account:{id:17,login:'demo'},scope:'present' as const,others:[],ssh:true,api:'1.10'}},
    'github.list':{value:sample()},
    'tunnel.overview':{configured:[],trusted:[],routes:[],session:null,unavailable:false},
    'workspace.pull':id=>urls[id]??null,
    'review.session':req=>{
      modes.push(req.mode)
      if(req.mode==='start')ready=true
      if(req.mode==='stop')ready=false
      return ready?{phase:'ready',text:'web-pr-3',pr:'team/web#3',sessionId:'current'}:{phase:'idle',text:''}
    }
  }})
  const view=await mount(panel,{locale:'ja-JP',host,persisted:{plugin:{accountId:17}}})
  const focus=(workspaceId:string)=>view.emit('workspace.changed',{context:{workspaceId,branch:'x',displayName:'x',terminals:[]}})
  const value=()=>view.valueOf({label:'PR の URL'})
  try{
    await focus('a')
    assert.equal(value(),urls.a)
    assert.ok(view.find({text:ja.linkedPr}))
    assert.ok(view.find({text:'作成して接続'}))
    await focus('c')
    assert.equal(value(),'')
    await focus('a')
    await view.press({label:'PR 入力をクリア'})
    await focus('a')
    assert.equal(value(),'')
    await view.type({label:'PR の URL'},'team/api#9')
    await focus('b')
    assert.equal(value(),'team/api#9')
    await view.press({label:'PR 入力をクリア'})
    await focus('c')
    await focus('b')
    assert.equal(value(),urls.b)
    assert.ok(!modes.includes('start'))
    await view.press({text:'作成して接続'})
    await focus('a')
    await view.press({text:'切断'})
    assert.equal(value(),urls.a)
    assert.equal(modes.filter(m=>m==='start').length,1)
    assert.ok(!JSON.stringify(view.persisted).includes('github.com/team'))
    assert.deepEqual(view.errors,[])
    assert.deepEqual(view.refusals,[])
  }finally{await view.unmount()}
})
