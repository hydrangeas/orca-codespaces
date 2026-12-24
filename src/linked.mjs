import {reviewKey} from './list.ts'

const identity=/^identity:wt2:([^:]+):([a-f0-9-]{36})$/i

// The desktop names a worktree on a paired server by that server's runtime ID.
// The server's own CLI knows the same worktree as local.
async function locate(host,workspaceId,signal){
  const match=identity.exec(workspaceId)
  if(match){
    const hostId=decodeURIComponent(match[1])
    return {hostId,selector:hostId.startsWith('runtime:')?'identity:wt2:local:'+match[2]:workspaceId}
  }
  const {workspaces}=await host.call('workspace.list',{}, {signal})
  const rows=workspaces.filter(w=>w.id===workspaceId)
  if(rows.length!==1||rows[0].kind!=='worktree'||!rows[0].projectId)return
  return {hostId:rows[0].hostId,selector:'id:'+rows[0].projectId+'::'+rows[0].path}
}

// linkedItems also contains PRs an agent merely mentioned. Only accept the PR
// that Orca links to the worktree itself.
export function pullUrl(worktree){
  const task=worktree?.linkedWorkItem
  const item=task??worktree?.linkedItems?.find(i=>i.type==='pr'&&i.number===worktree.linkedPR)
  return item?.provider==='github'&&item.type==='pr'&&reviewKey(item.url)?item.url:null
}

// This only offers a default. Any failure leaves the field for manual input.
export async function linkedPull(host,connect,workspaceId,signal){
  try{
    const target=await locate(host,workspaceId,signal)
    if(!target)return null
    const {hostId,selector}=target
    const remote=hostId?.startsWith('runtime:')?['--environment',decodeURIComponent(hostId.slice('runtime:'.length))]:[]
    const {worktree}=await connect()('worktree','show','--worktree',selector,...remote)
    return pullUrl(worktree)
  }catch{return null}
}
