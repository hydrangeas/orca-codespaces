import { msg } from './messages.ts'
import { cliCall, probeCli } from './orca-cli.mjs'
import { linkedPull } from './linked.mjs'
import { sessions } from './session.mjs'
import { reviewHandler, requestedReviews } from "./review"
import { provisionHandler } from './provision'
import { fastHandler, overview } from './fast'
import { operationGuard, perform } from './connection'
import { boundSpace, workspaceTracker } from './workspaces'
import { deleteSpace } from './delete'
import { closeRelays, relayAlias } from './tunnel.mjs'
import { commandText } from './commands'
import type { OrcaWorkerApi } from 'orca/worker'
import { diagnose, listSpaces } from './github'
import { copyToClipboard, localClient } from './windows.mjs'

let shutdown: (() => Promise<void>) | undefined

export async function deactivate() {
  const stop = shutdown
  shutdown = undefined
  await stop?.()
}

export default function activate(api: OrcaWorkerApi): void {
  const lifetime = new AbortController()
  const guard = operationGuard()
  api.panels.handle("github.requests", async (account, {signal}) => {
    const client = localClient(signal)
    if (client.error !== undefined) return {error:client.error}
    return requestedReviews(client.run, account)
  })
  const review = guard(reviewHandler())
  const tracker = workspaceTracker(api, (...args) => cliCall()(...args))
  let focused = ''
  const flow = sessions(review, {
    host: api.host,
    changed: (id: string) => api.panels.post('review.closed', id),
    bound: (...args: Parameters<typeof tracker.bind>) => tracker.bind(...args).catch(() => {})
  })
  shutdown = async () => {
    lifetime.abort()
    await Promise.all([flow.dispose(), closeRelays()])
  }
  api.panels.handle('workspace.pull', (id, { signal }) => linkedPull(api.host, cliCall, id, signal))
  api.panels.handle('review.desktop', input=>flow.desktop(input))
  api.panels.handle('review.session', async input => {
    if (input.mode === 'read') return input.probe && flow.read().phase==='idle' ? probeCli() : flow.poll()
    if (input.mode === 'stop') return flow.stop()
    const controller = new AbortController()
    const client = localClient(controller.signal)
    if (client.error !== undefined) {
      if(input.mode==='shutdown')return {...flow.read(),warning:msg.shutdownNeedsGh}
      return {phase:'error',text:client.error}
    }
    if(input.mode==='shutdown')return flow.shutdown({run:client.run,signal:controller.signal},input.alias,input.sessionId)
    if (input.mode !== 'start' || lifetime.signal.aborted) return flow.read()
    return flow.start(client, { ...input, workspaceId: focused }, controller)
  })
  api.panels.handle("github.review", (input, {signal}) => {
    const client = localClient(signal)
    if (client.error !== undefined) return { status: "error" as const, message: client.error }
    return review(client.run, input, signal)
  })
  const provision = guard(provisionHandler())
  api.panels.handle('github.provision', (input, { signal }) => {
    const client = localClient(signal)
    if (client.error !== undefined) return { status: 'error' as const, message: client.error }
    return provision(client.run, input, signal)
  })
  const remove = guard(deleteSpace)
  const track = () => tracker.scan().then(() => {}, () => {})
  api.events.on('workspace.created', track)
  api.events.on('workspace.changed', ({ context }) => {
    const id = context?.workspaceId ?? ''
    if (id === focused) return
    focused = id
    if (id) return track()
  })
  api.events.on('workspace.removed', async event => {
    if (event.kind !== 'worktree') return
    await tracker.removed(event.workspaceListId ?? event.workspaceId)
    api.panels.post('workspace.removals', true)
  })
  api.panels.handle('workspace.dismiss', async id => {
    if (id === null) await tracker.forget()
    else await tracker.dismiss(id)
    return true
  })
  api.panels.handle('workspace.offer', async (account, { signal }) => {
    const pending = await tracker.scan(account.id)
    if (!pending.length || signal.aborted) return null
    const client = localClient(signal)
    if (client.error !== undefined) return null
    const result = await listSpaces(client.run, account)
    if ('error' in result) return null
    for (const link of pending) {
      if (signal.aborted) return null
      const { id, ref, binding } = link
      const space = boundSpace(link, result.value.spaces)
      if (!binding || !space) {
        await tracker.dismiss(id)
        continue
      }
      const offer = { id, ref, repoId: binding.repoId }
      // Background reads must not take the guard used by explicit actions.
      const preview = await deleteSpace(client.run, { target: { ...space, account }, mode: 'preview', offer },
        signal, flow.read, relayAlias)
      if (preview.status === 'preview')
        return { offer, target: preview.target }
      if (preview.status === 'absent') await tracker.dismiss(id)
    }
    return null
  })
  api.panels.handle('github.delete', async (input, { signal }) => {
    if (input?.offer) {
      const { id, ref, repoId } = input.offer
      const pending = await tracker.scan(input.target.account.id).catch(() => [])
      if (!pending.some(p => p.id === id && p.ref === ref && p.binding?.space === input.target.id && p.binding.repoId === repoId))
        return { status: 'error' as const, message: msg.workspaceChanged }
    }
    const client = localClient(signal)
    if (client.error !== undefined) return { status: 'error' as const, message: client.error }
    const result = await remove(client.run, input, signal, flow.read, relayAlias)
    if (input?.offer && ['submitted', 'absent'].includes(result.status))
      await tracker.dismiss(input.offer.id).catch(() => {})
    return result
  })
  const connect = guard(perform)
  const manage = guard(fastHandler())
  api.panels.handle('tunnel.overview', (_, { signal }) => overview(signal))
  api.panels.handle('tunnel.manage', (input, { signal }) => manage(input, AbortSignal.any([signal, lifetime.signal])))
  api.panels.handle('github.connect', async (request, { signal }) => {
    const client = localClient(signal)
    if (client.error !== undefined) return { status: 'error' as const, message: client.error }
    return connect(client, request, signal)
  })
  api.panels.handle('command.copy', async (input, { signal }) => {
    return copyToClipboard(commandText(input), signal)
  })
  api.panels.handle('github.check', async (_, { signal }) => {
    const { major, minor } = api.api
    if (major !== 1 || minor < 2) return { error: msg.updateOrca }
    const client = localClient(signal)
    if (client.error !== undefined) return { error: client.error }
    return diagnose(client.run, client.ssh, major + '.' + minor)
  })
  api.panels.handle('github.list', async (account, { signal }) => {
    const client = localClient(signal)
    if (client.error !== undefined) return { error: client.error }
    const expected=flow.watching()
    const result=await listSpaces(client.run, account)
    if('value' in result)await flow.observe(account,result.value,expected)
    return result
  })
}
