import type { Message } from './messages'
import type { CopyRequest } from './commands'
import type { Snapshot } from './list'
import type { Account, Diagnostic, Result } from './github'

export type SessionInput = { mode:'read'|'stop', probe?:boolean } | {mode:'shutdown',alias:string,sessionId:string} | { mode:'start', account:Account, url:string, spaceId:number|null, resume:boolean, confirmed:true }
export type ToolStatus = Record<'codex' | 'claude', keyof typeof import('./ui').en.tools>
export type SessionState<T = Message> = {
  phase: string, text: string | T, sessionId?: string, selecting?: boolean, ending?: boolean,
  warning?: T, auth?: ToolStatus, agents?: ToolStatus, links?: ('codex'|'claude')[], alias?: string, pr?: string, sha?: string
}

export type Registration = {token:string,name:string,port:number}
export type Legacy = {hostId:string,projectId:string,label:string,branch:string,hidden:boolean}
export type DesktopInput = {sessionId:string} & ({action:'open'|'list'}|{action:'unlink',confirmed:true}|{action:'unregister',token:string}|{action:'toggle',item:Legacy})
declare module 'orca' {
  interface PluginPanelEvents { 'review.closed':string, 'workspace.removals': boolean }
  interface PluginRequests {
    'workspace.offer': { input: Account, output: { offer: import('./delete').Offer, target: import('./delete').DeleteTarget } | null }
    'workspace.dismiss': { input: string | null, output: boolean }
    'workspace.pull': { input: string, output: string | null }
    'review.desktop': { input: DesktopInput, output: {items?:Legacy[],registrations?:Registration[],message:Message} }
    'review.session': { input:SessionInput, output:SessionState }
    "github.requests": { input: Account, output: Result<{urls:string[], total:number}> }
    "github.review": { input: import("./review").Review, output: import("./review").Outcome }
    'tunnel.overview': { output: import('./fast').Overview }
    'tunnel.manage': { input: import('./fast').FastRequest, output: import('./fast').FastResult }
    'command.copy': { input: CopyRequest, output: boolean }
    'github.check': { output: Result<Diagnostic> }
    'github.list': { input: Account, output: Result<Snapshot> }
    'github.provision': {
      input: import('./provision').Provision
      output: { status: 'submitted' | 'unknown' } | { status: 'error', message: Message }
    }
    'github.delete': { input: import('./delete').DeleteRequest, output: import('./delete').DeleteResult }
    'github.connect': { input: import('./connection').Request, output: import('./connection').Outcome }
  }
}
