import { hostAlias, validTarget, type Target } from './connection.ts'
import { explain, listSpaces, matches, parseSpace } from './github.ts'
import { dedicatedTo, type Snapshot, type Space } from './list.ts'
import { msg, type Message } from './messages.ts'

export type DeleteTarget = Target & Pick<Space, 'unpushed' | 'uncommitted'>
export type Offer = { id: string, ref: string, repoId: number }
export type DeleteRequest = { target: DeleteTarget, offer?: Offer } & (
  { mode: 'preview' } | { mode: 'delete', confirmed: true }
)
export type DeleteResult =
  | { status: 'preview', target: DeleteTarget, message?: Message }
  | { status: 'submitted' }
  | { status: 'unknown' }
  | { status: 'absent', snapshot: Snapshot }
  | { status: 'error', message: Message }

type Run = (args: string[]) => Promise<string>
const error = (message: Message) => ({ status: 'error' as const, message })

// A target endpoint can return 404 for missing access. Only a complete,
// account-checked listing can establish that the original ID is gone.
async function checkMissing(run: Run, target: Target): Promise<DeleteResult> {
  const result = await listSpaces(run, target.account)
  if ('error' in result) return error(result.error)
  if (result.value.spaces.some(space => space.id === target.id)) return error(msg.ghNotFound)
  return { status: 'absent', snapshot: result.value }
}

export async function deleteSpace(run: Run, input: DeleteRequest, signal: AbortSignal,
  session: () => { phase: string, alias?: string }, relay: (signal: AbortSignal) => Promise<string | undefined>
): Promise<DeleteResult> {
  const target = input?.target
  if (!validTarget(target) || signal.aborted ||
      !(input.mode === 'preview' || (input.mode === 'delete' && input.confirmed === true)))
    return error(msg.accountOrSpaceChanged)

  const { account } = target
  const alias = hostAlias(target)
  const sessionBlock = () => {
    const live = session()
    if (live.alias === alias) return msg.deleteConnected
    if (live.phase === 'busy' && !live.alias) return msg.busy
  }
  const endpoint = '/user/codespaces/' + target.name
  // Only a 404 from this endpoint warrants checking for absence.
  const call = async (method: 'GET' | 'DELETE') => {
    try {
      return await run(['api', '--hostname', 'github.com', '--method', method, endpoint])
    } catch (cause) {
      if (cause instanceof Error && cause.message === 'HTTP_404') return null
      throw cause
    }
  }
  let fallback = msg.targetUnknown
  try {
    const before = sessionBlock()
    if (before) return error(before)
    if (!await matches(run, account)) return error(msg.accountChanged)
    // Read GitHub's metadata only. SSH and git commands can wake a stopped host.
    const raw = await call('GET')
    if (raw === null) return checkMissing(run, target)
    const space = parseSpace(JSON.parse(raw), account)
    if (space.id !== target.id || space.name !== target.name ||
        space.owner !== target.owner || space.repo !== target.repo) return error(msg.accountOrSpaceChanged)
    if (input.offer && (space.repoId !== input.offer.repoId || !dedicatedTo(space, input.offer.ref))) return error(msg.accountOrSpaceChanged)
    fallback = msg.relayUnavailable
    if (await relay(signal) === alias) return error(msg.deleteConnected)
    fallback = msg.checkAuth
    if (!await matches(run, account) || signal.aborted) return error(msg.accountChanged)
    const after = sessionBlock()
    if (after) return error(after)

    const current = { ...space, account }
    if (input.mode === 'preview') return { status: 'preview', target: current }
    if (space.state !== target.state || space.branch !== target.branch ||
        space.unpushed !== target.unpushed || space.uncommitted !== target.uncommitted)
      return { status: 'preview', target: current, message: msg.deleteChanged }
  } catch (cause) {
    return error(explain(cause, fallback))
  }

  // A lost response can follow a successful deletion. Only report failure
  // when GitHub explicitly rejected the request.
  try {
    if (await call('DELETE') === null) return checkMissing(run, target)
    return { status: 'submitted' }
  } catch (cause) {
    const code = cause instanceof Error ? cause.message : ''
    if (code === 'RATE_LIMIT' || (/^HTTP_4\d\d$/.test(code) && code !== 'HTTP_408'))
      return error(explain(cause, msg.deleteFailed))
    return { status: 'unknown' }
  }
}
