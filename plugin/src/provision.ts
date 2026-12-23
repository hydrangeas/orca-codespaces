import { msg, type Message } from './messages.ts'
import { listSpaces, matches, type Account } from './github.ts'
import { hasRepository, repositoryKey } from './list.ts'

export type Provision = { account: Account, repository: string, confirmed: true }
type Run = (args: string[]) => Promise<string>
const error = (message: Message) => ({ status: 'error' as const, message })

export function provisionHandler() {
  // A submitted POST may take time to become visible, even after a timeout.
  const submitted = new Map<string, number>()
  return async (run: Run, input: Provision, signal: AbortSignal) => {
    const key = repositoryKey(input?.repository)
    if (!key || input.confirmed !== true) return error(msg.confirmRepo)
    const { account } = input
    const result = await listSpaces(run, account)
    if ('error' in result) return error(result.error)
    if (hasRepository(result.value.spaces, key)) {
      return error(msg.repoExists)
    }
    let id: number
    try {
      const repo = JSON.parse(await run(['api', '--hostname', 'github.com', '--method', 'GET', '/repos/' + key]))
      id = repo.id
      if (!Number.isSafeInteger(id) || id <= 0 || repo.full_name.toLowerCase() !== key || repo.archived || repo.disabled)
        return error(msg.checkRepo)
      if (!await matches(run, account) || signal.aborted) return error(msg.createCancelled)
    } catch {
      return error(msg.repoAccess)
    }
    const token = account.id + '/' + id
    const now = Date.now()
    for (const [k, until] of submitted) if (until <= now) submitted.delete(k)
    if (submitted.has(token)) return error(msg.alreadyRequested)
    submitted.set(token, now + 5 * 60_000)
    try {
      await run(['api', '--hostname', 'github.com', '--method', 'POST', '/user/codespaces',
        '-F', 'repository_id=' + id, '-F', 'multi_repo_permissions_opt_out=true'])
      return { status: 'submitted' as const }
    } catch (cause) {
      if (cause instanceof Error && /^HTTP_4(00|01|03|04|22)$/.test(cause.message)) {
        submitted.delete(token)
        return error(msg.creationDenied)
      }
      return { status: 'unknown' as const }
    }
  }
}
