import {test} from 'node:test'
import assert from 'node:assert/strict'
import {cliCall,windowsCli} from '../src/orca-cli.mjs'
const target={file:'test',source:'bundle'}
test('Windows AOT app resources precede unrelated GUI and PATH entries',()=>{
  const p={env:{ORCA_APP_RESOURCES_PATH:'C:\\Program Files\\Orca\\resources'},execPath:'C:\\Runtime\\worker.exe'}
  assert.equal(windowsCli(p,()=>true).file,'C:\\Program Files\\Orca\\resources\\bin\\orca.exe')
  assert.equal(windowsCli(p,()=>false,()=> 'C:\\App\\Orca.exe'),undefined)
  assert.equal(windowsCli(p,()=>false,()=> 'C:\\App\\resources\\bin\\orca.exe').source,'PATH')
})
test('CLI command uses argument array, accepts BOM and launcher notice',async()=>{
  const call=cliCall(target,(file,args,opt,done)=>{
    assert.deepEqual(args,['environment','list','--json'])
    assert.equal(opt.shell,false)
    done(null,'\uFEFFnotice\r\n{\n"id":"local","ok":true,"result":{"environments":[]}}')
  })
  assert.deepEqual(await call('environment','list'),{environments:[]})
})
for(const [err,output,reason] of [[null,'','EMPTY'],[null,'secret','INVALID_JSON'],[{code:'EACCES'},'secret','EACCES'],[{killed:true},'secret','TIMEOUT'],[null,'{"ok":true,"result":{}}','FORMAT'],[{code:1},'{"error":{"code":"invalid_argument","message":"secret"}}','1/invalid_argument']]){
  test('safe CLI diagnosis '+reason,async()=>{
    await assert.rejects(cliCall(target,(_f,_a,_o,done)=>done(err,output,'secret'))('environment','list'),e=>Object.values(e.userText).every(text=>text.includes(reason)&&!text.includes('secret')))
  })
}
