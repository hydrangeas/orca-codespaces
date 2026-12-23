import {execFile} from 'node:child_process'
import {existsSync,realpathSync} from 'node:fs'
import {basename,dirname,isAbsolute,join,win32} from 'node:path'
import {homedir} from 'node:os'
import * as proc from 'node:process'
import {locate} from './windows.mjs'

// A Windows AOT worker can live under userData, outside the Electron installation.
// Orca.exe in the application root is the GUI, not the CLI launcher.
export function windowsCli(p,exists=existsSync,find=locate){
  const roots=[p.env.ORCA_APP_RESOURCES_PATH,p.resourcesPath,p.execPath&&win32.join(win32.dirname(p.execPath),'resources')]
  for(const root of roots){
    if(!root||!win32.isAbsolute(root))continue
    const file=win32.join(root,'bin','orca.exe')
    if(exists(file))return {file,source:'bundle'}
  }
  const file=find('orca.exe')
  if(file&&win32.basename(win32.dirname(file)).toLowerCase()==='bin'&&
     (win32.basename(win32.dirname(win32.dirname(file))).toLowerCase()==='resources'||exists(win32.join(win32.dirname(file),'orca-launcher.cfg'))))
    return {file,source:'PATH'}
}
function resolveCli(){
  if(proc.platform==='win32')return windowsCli(proc)
  // GNOME also installs an unrelated executable named orca. Never run it
  // (even for a version probe). Resolve symlinks before checking the layout.
  const resources=proc.env.ORCA_APP_RESOURCES_PATH||proc.resourcesPath
  const userBin=join(homedir(),'.orca','cli','bin')
  for(const name of ['orca-ide','orca']){
    const bundled=resources&&isAbsolute(resources)&&join(resources,'bin',name)
    if(bundled&&existsSync(bundled))return {file:bundled,source:'bundle'}
    const path=locate(name)
    if(!path)continue
    let file
    try{file=realpathSync(path)}catch{continue}
    const bin=dirname(file)
    const root=dirname(bin)
    if(!['orca','orca-ide'].includes(basename(file))||basename(bin)!=='bin')continue
    if(bin===userBin||['Resources','resources'].includes(basename(root))||
       existsSync(join(bin,'orca-launcher.cfg'))||existsSync(join(root,'orcad','out','cli','index.js')))
      return {file,source:'PATH'}
  }
}

export function cliCall(target=resolveCli(),run=execFile){
  const error=(reason,detail)=>Object.assign(Error(reason),{
    userText:'Orca CLI ['+(target?.source??'未検出')+' / '+reason+'] '+detail
  })
  if(!target)throw error('NOT_FOUND','Orca の CLI ランチャーを確認してください。')
  const env={...proc.env}
  for(const key of ['ORCA_ENVIRONMENT','ORCA_PAIRING_CODE','ORCA_REMOTE_PAIRING','ORCA_WORKTREE_ID',
    'ORCA_TERMINAL_HANDLE','ELECTRON_RUN_AS_NODE','BUN_BE_BUN','BUN_OPTIONS','NODE_OPTIONS'])delete env[key]
  return (...args)=>new Promise((resolve,reject)=>{
    // Never propagate raw stdout, stderr, command lines or exception text to the panel.
    const done=(err,stdout='',stderr='')=>{
      let response
      const text=stdout.trim()
      try{response=JSON.parse(text)}catch{
        // A launcher can print diagnostics before the JSON document.
        const start=text.search(/^\s*\{\s*"(?:(?:id)|(?:ok))"\s*:/m)
        if(start>0)try{response=JSON.parse(text.slice(start))}catch{}
      }
      if(err||response?.ok===false){
        const diagnostic=stderr+' '+(response?.error?.message??'')
        const kind=err?.killed?'TIMEOUT':err?.code??'REJECTED'
        const reason=/^(?:-?\d+|EACCES|ENOENT|EPERM|EBUSY|TIMEOUT|REJECTED|ERR_CHILD_PROCESS_STDIO_MAXBUFFER)$/.test(String(kind))?kind:'SPAWN'
        const detail=/unable to locate|cannot find module/i.test(diagnostic)?'ランチャーがアプリ本体または CLI を見つけられません。':
          /permission denied|access is denied|EACCES|EPERM/i.test(diagnostic)?'アクセスが拒否されました。':
          /unknown command|unrecognized command|unknown flag/i.test(diagnostic)?'このコマンドはサポートされていません。Orca のバージョンを確認してください。':
          /profile|user data|userData/i.test(diagnostic)?'プロファイルを確認してください。':
          'コマンドに失敗しました。'
        const code=response?.error?.code
        return reject(error(String(reason)+(['invalid_argument','not_found','internal_error','unavailable','unauthorized','permission_denied','runtime_unavailable'].includes(code)?'/'+code:''),detail))
      }
      if(response?.ok!==true||!response.result)return reject(error(text?'INVALID_JSON':'EMPTY','応答を確認できません。'))
      if(args[0]==='environment'&&args[1]==='list'&&!Array.isArray(response.result.environments))
        return reject(error('FORMAT','環境一覧の形式が想定と異なります。'))
      resolve(response.result)
    }
    try{run(target.file,[...args,'--json'],{env,shell:false,windowsHide:true,encoding:'utf8',timeout:30000,maxBuffer:4194304},done)}
    catch(e){done(e)}
  })
}

export async function probeCli(target){
  try{
    await cliCall(target)('environment','list')
    return {phase:'checked',text:'Orca CLI の確認が完了しました'}
  }catch(e){
    return {phase:'error',text:(e.userText??'Orca CLI [INIT] 初期化に失敗しました。')+' Codespace の作成・再開は行っていません。'}
  }
}
