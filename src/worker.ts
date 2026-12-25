import { msg } from './messages.ts'
import { cliCall, probeCli } from './orca-cli.mjs'
import { linkedPull } from './linked.mjs'
import { sessions } from './session.mjs'
import { reviewHandler, requestedReviews } from "./review"
import { provisionHandler } from './provision'
import { fastHandler, overview } from './fast'
import { operationGuard, perform } from './connection'
import { deleteSpace } from './delete'
import { relayAlias } from './tunnel.mjs'
import { commandText } from './commands'
import type { OrcaWorkerApi } from 'orca/worker'
import { diagnose, listSpaces } from './github'
import { copyToClipboard, localClient } from './windows.mjs'

export default function activate(api: OrcaWorkerApi): void {
  const guard = operationGuard()
  api.panels.handle("github.requests", async (account, {signal}) => {
    const client = localClient(signal)
    if (client.error !== undefined) return {error:client.error}
    return requestedReviews(client.run, account)
  })
  const review = guard(reviewHandler())
  const flow = sessions(review,{host:api.host,changed:(id:string)=>api.panels.post('review.closed',id)})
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
    return flow.start(client,input,controller)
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
  api.panels.handle('github.delete', (input, { signal }) => {
    const client = localClient(signal)
    if (client.error !== undefined) return { status: 'error' as const, message: client.error }
    return remove(client.run, input, signal, alias => {
      const live = flow.read()
      return live.alias === alias || (live.phase === 'busy' && !live.alias)
    }, relayAlias)
  })
  const connect = guard(perform)
  const manage = guard(fastHandler())
  api.panels.handle('tunnel.overview', (_, { signal }) => overview(signal))
  api.panels.handle('tunnel.manage', (input, { signal }) => manage(input, signal))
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
