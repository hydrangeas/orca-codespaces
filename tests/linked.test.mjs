import {test} from 'node:test'
import assert from 'node:assert/strict'
import {linkedPull,pullUrl} from '../src/linked.mjs'

const url='https://github.com/team/web/pull/4'
const item={provider:'github',type:'pr',number:4,url}
const uuid='004a075f-8d18-4ae5-812f-7f41967ec8aa'

test('only the PR linked to the worktree counts, not one an agent mentioned',()=>{
  assert.equal(pullUrl({linkedPR:4,linkedWorkItem:item}),url)
  assert.equal(pullUrl({linkedPR:4,linkedWorkItem:null,linkedItems:[{...item,number:3,url:url.replace('4','3')},item]}),url)
  assert.equal(pullUrl({linkedPR:null,linkedWorkItem:null,linkedItems:[item]}),null)
  assert.equal(pullUrl({linkedWorkItem:{...item,type:'issue'}}),null)
  assert.equal(pullUrl({linkedWorkItem:{...item,url:'https://example.com/team/web/pull/4'}}),null)
  assert.equal(pullUrl(undefined),null)
})

test('the worktree is read from the host that owns it',async()=>{
  const rows=[{id:'local-row',kind:'worktree',projectId:'p',path:'/src/a',hostId:null},
    {id:'remote-row',kind:'worktree',projectId:'q',path:'/src/b',hostId:'runtime:server-1'},
    {id:'folder',kind:'folder',projectId:'p',path:'/src',hostId:'local'}]
  const host={call:async()=>({workspaces:rows,truncated:false})}
  const calls=[]
  const connect=()=>async(...args)=>{calls.push(args.slice(3));return {worktree:{linkedWorkItem:item}}}
  assert.equal(await linkedPull(host,connect,'local-row'),url)
  assert.equal(await linkedPull(host,connect,'remote-row'),url)
  assert.equal(await linkedPull(host,connect,'identity:wt2:runtime%3Aserver-1:'+uuid),url)
  assert.equal(await linkedPull(host,connect,'identity:wt2:local:'+uuid),url)
  assert.deepEqual(calls,[['id:p::/src/a'],['id:q::/src/b','--environment','server-1'],
    ['identity:wt2:local:'+uuid,'--environment','server-1'],['identity:wt2:local:'+uuid]])
  assert.equal(await linkedPull(host,connect,'folder'),null)
  assert.equal(await linkedPull(host,connect,'missing'),null)
  assert.equal(calls.length,4)
})

test('a missing CLI or unreachable host offers nothing',async()=>{
  const id='identity:wt2:local:'+uuid
  assert.equal(await linkedPull({},()=>{throw Error('NOT_FOUND')},id),null)
  assert.equal(await linkedPull({},()=>async()=>{throw Error('TIMEOUT')},id),null)
})
