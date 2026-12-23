import {test} from 'node:test'
import assert from 'node:assert/strict'
import {reviewHandler} from '../src/review.ts'
import {reviewKey} from '../src/list.ts'

const account={login:'me',id:7}, sha='a'.repeat(40), url='https://github.com/Team/App/pull/42'
const base={account,url}, preview={...base,mode:'preview'}
const create={...base,mode:'create',confirmed:true,repoId:11,sha}
const verify={...create,mode:'verify',spaceId:17}
const space={owner:account,id:17,name:'good-name',state:'Available',display_name:'app-pr-42',repository:{id:11,owner:{login:'Team'},name:'App'}}
function mock(opt={}) {
  const handler=reviewHandler(),calls=[]
  let pulls=0
  const run=async args=>{
    calls.push(args)
    if(args[0]==='codespace') return opt.remote??sha
    if(args.includes('/user'))return JSON.stringify(opt.account??account)
    if(args.includes('--slurp'))return JSON.stringify([{total_count:opt.spaces?.length??0,codespaces:opt.spaces??[]}])
    if(args.includes('/repos/team/app/pulls/42'))return JSON.stringify({number:42,base:{id:11,full_name:'Team/App',disabled:false,archived:false},head:11,sha,state:'open',...opt.pr,...(pulls++?opt.later:{})})
    if(args.includes('POST')){
      if(opt.failure)throw Error(opt.failure)
      return JSON.stringify(space)
    }
    throw Error('unexpected')
  }
  return {calls,send:(input,aborted=false)=>handler(run,input,{aborted}),posts:()=>calls.filter(a=>a.includes('POST'))}
}
test('strict PR identifiers and bounded display name',()=>{
  assert.deepEqual(reviewKey(url),reviewKey('team/app#42'))
  assert.equal(reviewKey('x/'+'x'.repeat(90)+'#42').display.length,48)
  for(const bad of ['a/b#0','a/b#-1',url+';ls',url+'?x',url+'/files','https://example.org/a/b/pull/42','a/..#42','a/b#99999999999999999999'])assert.equal(reviewKey(bad),null)
})
test('preview is read-only, POST once per PR including concurrent calls',async()=>{
  const m=mock({spaces:[{...space,display_name:'app-pr-10'}]})
  assert.equal((await m.send(preview)).plan.sha,sha)
  assert.equal(m.posts().length,0)
  const responses=await Promise.all([m.send(create),m.send(create)])
  assert.equal(responses.filter(x=>x.status==='submitted').length,1)
  assert.deepEqual(m.posts(),[['api','--hostname','github.com','--method','POST','/user/codespaces','-F','pull_request[repository_id]=11','-F','pull_request[pull_request_number]=42','-f','display_name=app-pr-42','-F','multi_repo_permissions_opt_out=true','-F','idle_timeout_minutes=30']])
})
for(const [caseName,opt,request] of [
 ['fork',{pr:{head:12}}],['closed',{pr:{state:'closed'}}],['updated',{pr:{sha:'b'.repeat(40)}}],
 ['account',{account:{id:8,login:'other'}}],['redirect',{pr:{number:4}}],['duplicate',{spaces:[space]}],
 ['stopped',{spaces:[{...space,state:'Shutdown',display_name:'other',pulls_url:'https://api.github.com/repos/team/app/pulls/42'}]}],
 ['unconfirmed',{}, {...create,confirmed:false}],['cancelled',{}]
])test('no creation: '+caseName,async()=>{
  const m=mock(opt)
  assert.equal((await m.send(request??create,caseName==='cancelled')).status,'error')
  assert.equal(m.posts().length,0)
})
test('timeout cannot trigger an automatic resubmission',async()=>{
  const m=mock({failure:'TIMEOUT'})
  assert.equal((await m.send(create)).status,'unknown')
  await m.send(create)
  assert.equal(m.posts().length,1)
})
test('remote git only, exact commit, recheck after SSH',async()=>{
  const m=mock({spaces:[space]})
  assert.equal((await m.send(verify)).status,'verified')
  assert.deepEqual(m.calls.filter(a=>a[0]!=='api'),[['codespace','ssh','-c','good-name','--','git','-C','/workspaces/App','rev-parse','--verify','HEAD']])
  for(const opts of [{remote:'bad'},{later:{sha:'b'.repeat(40)}},{later:{state:'closed'}},{spaces:[{...space,state:'Shutdown'}]}]){
    const n=mock({spaces:[space],...opts})
    assert.equal((await n.send(verify)).status,'error')
    assert.equal(n.posts().length,0)
  }
})

import { requestedReviews } from '../src/review.ts'
test('inbox is read only and rejects invalid links or account drift',async()=>{
  const request=(link,drift=false)=>{
    let calls=0
    return requestedReviews(async args=>{
      assert.ok(args.includes('GET'))
      if(args.includes('/user'))return JSON.stringify(calls++&&drift?{...account,id:9}:account)
      assert.ok(args.includes('q=is:pr is:open review-requested:@me'))
      return JSON.stringify({items:[link],total_count:1,incomplete_results:false})
    },account)
  }
  assert.deepEqual(await request(url),{value:{urls:[url],total:1}})
  assert.ok((await request('https://example.org/a/b/pull/42')).error)
  assert.ok((await request(url,true)).error)
})
