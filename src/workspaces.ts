import type { OrcaWorkerApi } from 'orca/worker'
import { pullUrl } from './linked.mjs'
import { dedicatedTo, reviewKey, type Space } from './list.ts'

type Binding = { space: number, repoId: number }
type Link = { id: string, host: string, ref: string, binding?: Binding }
type State = { account: number, links: Link[], pending: Link[] }
type Tree = { repoId: string, path: string, hostId: string, linkedPR?: number, linkedWorkItem?: { type: string, provider: string } }
type Page = { worktrees: Tree[], truncated: boolean, hostScope?: { omittedHostIds: string[] } }
type Api = Pick<OrcaWorkerApi, 'storage' | 'host'>
const key = 'workspaceLinks'

export function boundSpace({ binding, ref }: Link, spaces: Space[]) {
  if (!binding) return
  return spaces.find(s => s.id === binding.space && s.repoId === binding.repoId && dedicatedTo(s, ref))
}

// One CLI call per runtime. The desktop's workspace ids are the ones
// workspace.removed reports, even for a server that calls itself local.
async function inventory(api: Api, run: (...args: string[]) => Promise<Page>) {
  const { workspaces, truncated } = await api.host.call('workspace.list', {})
  if (truncated !== false) return
  const pages = new Map<string, Page>()
  const links: Link[] = []
  const ids = new Set<string>()
  for (const row of workspaces) {
    if (row.kind !== 'worktree') continue
    if (ids.has(row.id)) return
    ids.add(row.id)
    const host = row.hostId ?? 'local'
    const remote = host.startsWith('runtime:') ? decodeURIComponent(host.slice(8)) : ''
    let page = pages.get(remote)
    if (!page) {
      page = await run('worktree', 'list', '--limit', '500', ...(remote ? ['--environment', remote] : []))
      if (page.truncated !== false || page.hostScope?.omittedHostIds.length) return
      pages.set(remote, page)
    }
    const matches = page.worktrees.filter(w => w.hostId === (remote ? 'local' : host) &&
      w.repoId === row.projectId && w.path === row.path)
    if (matches.length !== 1) return
    const tree = matches[0]
    const pr = reviewKey(pullUrl(tree))
    if (pr) links.push({ id: row.id, host, ref: pr.repository + '#' + pr.number })
    else if (tree.linkedWorkItem?.type === 'pr' && tree.linkedWorkItem.provider === 'github' ||
      (!tree.linkedWorkItem && tree.linkedPR)) return
  }
  return { ids, links }
}

export function workspaceTracker(api: Api, run: (...args: string[]) => Promise<Page>) {
  // Events and panel requests can overlap. Serialize read-modify-write so a
  // late inventory cannot resurrect a dismissed prompt or drop a removal.
  let tail = Promise.resolve()
  function update<T>(fn: (state: State | null) => Promise<T>) {
    const task = tail.then(async () => fn(await api.storage.get(key) as State | null))
    tail = task.then(() => {}, () => {})
    return task
  }

  function scan(account?: number) {
    return update(async saved => {
      const state: State | null = account && account !== saved?.account
        ? { account, links: [], pending: [] } : saved
      if (!state) return []
      const before = JSON.stringify(saved)
      const current = await inventory(api, run)
      if (!current) return []
      const { ids, links } = current
      // A disconnected runtime can disappear from workspace.list. Infer
      // missed removals only for local worktrees with stable identities.
      for (const link of state.links) {
        if (ids.has(link.id)) {
          const same = links.find(l => l.id === link.id && l.host === link.host && l.ref === link.ref)
          if (same && link.binding) same.binding = link.binding
          continue
        }
        if (link.host === 'local' && link.id.startsWith('identity:wt2:local:')) {
          if (link.binding) state.pending.push(link)
        } else links.push(link)
      }
      state.links = links
      state.pending = state.pending.filter((p, i, all) => {
        if (ids.has(p.id)) return false
        const survivor = links.find(l => l.ref === p.ref)
        if (survivor) {
          // Carry the verified IDs until the last workspace goes away.
          survivor.binding ??= p.binding
          return false
        }
        return all.findIndex(l => l.ref === p.ref) === i
      })
      if (JSON.stringify(state) !== before) await api.storage.set(key, state)
      return state.pending
    })
  }

  return {
    scan,
    // Only a verified review session can establish the binding, and only
    // while its originating workspace still has the matching PR link.
    bind: (account: number, id: string, ref: string, binding: Binding) => update(async state => {
      if (!state || state.account !== account) return
      let link = state.links.find(l => l.id === id && l.ref === ref)
      if (!link) {
        // Linking a PR to the focused worktree need not change focus.
        const current = await inventory(api, run)
        link = current?.links.find(l => l.id === id && l.ref === ref)
        if (!link) return
        state.links = state.links.filter(l => l.id !== id)
        state.links.push(link)
      }
      link.binding = binding
      await api.storage.set(key, state)
    }),
    removed: (id: string) => update(async state => {
      const link = state?.links.find(l => l.id === id)
      if (!state || !link) return
      state.links = state.links.filter(l => l !== link)
      if (link.binding) state.pending.push(link)
      await api.storage.set(key, state)
    }),
    dismiss: (id: string) => update(async state => {
      if (!state) return
      state.pending = state.pending.filter(p => p.id !== id)
      await api.storage.set(key, state)
    }),
    forget: () => update(() => api.storage.delete(key))
  }
}
