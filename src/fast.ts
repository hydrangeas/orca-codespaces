import { msg, type Message } from './messages.ts'
import { hostAlias, validTarget, verifyTarget, type Target } from './connection.ts'
import { localClient, localPaths } from './windows.mjs'
import * as relay from './tunnel.mjs'

type Route = { alias: string, revision: string }
type Session = { alias: string, generation: string, active: number }
export type FastRequest =
  | { action: 'start', target: Target }
  | { action: 'restore', route: Route, generation?: string, onlyIdle?: boolean }
  | { action: 'stop', generation: string, onlyIdle?: boolean }
export type FastResult =
  | { status: 'ready', session: Session, route?: Route }
  | { status: 'idle', restored?: string, routes?: Route[], inventory?: Overview }
  | { status: 'error', message: Message }

export type Overview = {
  configured: string[], trusted: string[], routes: Route[]
  session: Session | null
  unavailable: boolean
}

export async function overview(signal: AbortSignal): Promise<Overview> {
  return relay.overview(localPaths(), signal)
}

const messages = new Map([
  ['changed', msg.relayChanged],
  ['include', msg.checkInclude],
  ['conflict', msg.relayConflict],
  ['busy', msg.relayBusy],
  ['failed-init', msg.relayInit],
  ['failed-listener', msg.relayListener],
  ['failed-ssh', msg.relaySsh],
])

export function fastHandler(backend = relay, client = localClient) {
  return async (request: FastRequest, signal: AbortSignal): Promise<FastResult> => {
    let message = msg.relayUnavailable
    try {
      signal.throwIfAborted()
      const idle = async (restored?: string): Promise<FastResult> => {
        const inventory = await backend.overview?.(localPaths(), signal)
        return { status: 'idle', restored, routes: inventory?.routes, inventory }
      }
      if (request.action === 'restore') {
        const local = localPaths()
        const { alias, revision } = request.route
        message = msg.relayStale
        if (!local) throw new Error('config')
        await backend.checkRestore(local, alias, revision)
        const current = await backend.inspect(signal)
        if (current) {
          if (current.alias !== alias || current.generation !== request.generation) throw new Error()
          message = msg.relayStopFailed
          if (await backend.stop(current.generation, signal, request.onlyIdle)) throw new Error()
        }
        message = msg.relayRestoreFailed
        await backend.switchRoute(local, alias, revision, false, signal)
        return await idle(alias)
      }
      if (request.action === 'stop') {
        message = msg.stopUnknown
        const session = await backend.stop(request.generation, signal, request.onlyIdle)
        return session ? { status: 'ready', session } : await idle()
      }
      const local = client(signal)
      if (!local.paths?.ssh || !local.run) return { status: 'error', message: msg.checkGhSsh }
      const { target } = request
      if (request.action !== 'start' || !validTarget(target) || target.state !== 'Available')
        return { status: 'error', message: msg.selectRunning }
      const existing = await backend.inspect(signal)
      if (existing) return { status: 'ready', session: existing }
      const alias = hostAlias(target)
      message = msg.firstConnectionRequired
      const before = await backend.prepare(local.paths, alias, target.name)
      message = msg.relayVerify
      if (!await verifyTarget(local.run, target, signal)) throw new Error('mismatch')
      const config = await backend.prepare(local.paths, alias, target.name)
      if (config.revision !== before.revision) throw new Error('conflict')
      message = msg.relaySetupFailed
      const session = await backend.launch(local.paths, alias, target.name, config.login, signal)
      try {
        message = msg.pinFailed
        const revision = await backend.switchRoute(local.paths, alias, config.revision, true, signal)
        return { status: 'ready', session, route: { alias, revision } }
      } catch (error) {
        try { await backend.stop(session.generation, new AbortController().signal, true) }
        catch { return { status: 'error', message: msg.relayCleanupFailed } }
        throw error
      }
    } catch (error) {
      const reason = error instanceof Error ? messages.get(error.message) : undefined
      return { status: 'error', message: reason ?? message }
    }
  }
}
