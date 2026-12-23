import { msg, verified, submitted, type Message } from './messages.ts'
import { matches, listSpaces, type Account } from './github.ts'
import { reviewKey } from './list.ts'

type Run = (args: string[]) => Promise<string>
type Base = { account: Account, url: string }
export type Review = Base & ({ mode: 'preview' } | { mode: 'create', sha: string, repoId: number, confirmed: true }
  | { mode: 'verify', spaceId: number, sha: string, repoId: number, confirmed: true })
type Plan = { sha: string, repoId: number, display: string, existing: { id: number, name: string, state: string }[] }
export type Outcome = { status: 'preview', plan: Plan } | { status: 'error' | 'verified' | 'submitted' | 'unknown', message: Message, name?:string }
const fail = (message: Message): Outcome => ({ status: 'error', message })
const get = ['api', '--hostname', 'github.com', '--method', 'GET']
export async function inspectPull(run: Run, url: string) {
  const key = reviewKey(url)
  if (!key) throw Error('Invalid URL')
  const data = JSON.parse(await run([...get, '/repos/' + key.repository + '/pulls/' + key.number,
    '--jq', '{number,state,base:.base.repo|{id,full_name,archived,disabled},head:.head.repo.id,sha:.head.sha}']))
  const id = data.base.id
  if (data.number !== key.number || data.base.full_name.toLowerCase() !== key.repository ||
      !Number.isSafeInteger(id) || id <= 0 || data.base.archived !== false || data.base.disabled !== false ||
      typeof data.sha !== 'string' || !/^[0-9a-f]{40}$/.test(data.sha)) throw Error('Invalid PR')
  return { ...key, open: data.state === 'open', sameRepo: id === data.head, sha: data.sha as string, repoId: id as number }
}

export function reviewHandler() {
  const pending = new Map<string,number>()
  return async (run: Run, input: Review, signal: AbortSignal): Promise<Outcome> => {
    try {
      if (!reviewKey(input?.url) || !['preview','create','verify'].includes(input.mode) ||
          (input.mode !== 'preview' && input.confirmed !== true)) return fail(msg.invalidPr)
      const result = await listSpaces(run, input.account)
      if ('error' in result) return fail(result.error)
      const pr = await inspectPull(run, input.url)
      if (!pr.open || !pr.sameRepo) return fail(msg.unsupportedPr)
      const existing = result.value.spaces.filter(s =>
        (s.owner + '/' + s.repo).toLowerCase() === pr.repository &&
        (s.pr === pr.number || (!s.pr && s.display === pr.display)))
      if (!await matches(run, input.account) || signal.aborted) return fail(msg.reviewCancelled)
      if (input.mode === 'preview') return { status: 'preview', plan: {
        sha: pr.sha, repoId: pr.repoId, display: pr.display, existing: existing.map(({id,name,state}) => ({id,name,state})) } }
      if (input.mode === 'verify') {
        if (input.sha !== pr.sha || input.repoId !== pr.repoId) return fail(msg.prUpdated)
        const target = existing.find(s => s.id === input.spaceId)
        if (!target || target.state !== 'Available' || !/^[a-z0-9][a-z0-9-]*$/i.test(target.name))
          return fail(msg.refreshAfterStart)
        // gh forwards argv through an SSH shell. Only allow a single literal repository component.
        if (!/^[a-z0-9_.-]{1,100}$/i.test(target.repo) || target.repo === '.' || target.repo === '..')
          return fail(msg.pathUnknown)
        const root = '/workspaces/' + target.repo
        const sha = (await run(['codespace','ssh','-c',target.name,'--','git','-C',root,'rev-parse','--verify','HEAD'])).trim()
        const latest = await inspectPull(run, input.url)
        if (sha !== pr.sha || latest.sha !== sha || latest.repoId !== pr.repoId || !latest.open || !latest.sameRepo ||
            signal.aborted || !await matches(run, input.account)) return fail(msg.reviewMismatch)
        return { status:'verified', message:verified(target.name, root, sha) }
      }
      if (input.sha !== pr.sha || input.repoId !== pr.repoId || existing.length)
        return fail(msg.reviewExists)
      const token = input.account.id + '/' + pr.repoId + '/' + pr.number
      const now = Date.now()
      for (const [k,until] of pending) if (until <= now) pending.delete(k)
      if (pending.has(token)) return fail(msg.reviewPending)
      pending.set(token, now + 300000)
      try {
        const created = JSON.parse(await run(['api','--hostname','github.com','--method','POST','/user/codespaces',
          '-F','pull_request[repository_id]=' + pr.repoId, '-F','pull_request[pull_request_number]=' + pr.number,
          '-f','display_name=' + pr.display, '-F','multi_repo_permissions_opt_out=true','-F','idle_timeout_minutes=30']))
        if (created.owner?.id !== input.account.id || created.repository?.id !== pr.repoId ||
            typeof created.name !== 'string' || !/^[a-z0-9][a-z0-9-]*$/i.test(created.name)) throw Error('Unknown')
        return { status:'submitted', name:created.name, message:submitted(created.name) }
      } catch (e) {
        if (e instanceof Error && /^HTTP_4(00|01|03|04|22)$/.test(e.message)) {
          pending.delete(token)
          return fail(msg.reviewDenied)
        }
        return { status:'unknown', message:msg.reviewUnknown }
      }
    } catch { return fail(msg.reviewFailed) }
  }
}

export async function requestedReviews(run: Run, account: Account) {
  const error = msg.requestsFailed
  try {
    if (!await matches(run,account)) return {error}
    const page = JSON.parse(await run([...get, '/search/issues',
      '-f','q=is:pr is:open review-requested:@me','-f','sort=updated','-F','per_page=10',
      '--jq','{incomplete_results,total_count,items:[.items[].html_url]}']))
    if (!Array.isArray(page.items) || page.items.length > 10 || !page.items.every((v:unknown) =>
        typeof v === 'string' && v.startsWith('https://github.com/') && reviewKey(v)) ||
        !Number.isSafeInteger(page.total_count) || page.total_count < page.items.length ||
        page.incomplete_results !== false || !await matches(run,account)) return {error}
    return { value: { urls:page.items as string[], total:page.total_count as number } }
  } catch { return {error} }
}
