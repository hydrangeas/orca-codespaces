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
  | { status: 'error', message: string }

export type Overview = {
  configured: string[], trusted: string[], routes: Route[]
  session: Session | null
  unavailable: boolean
}

export async function overview(signal: AbortSignal): Promise<Overview> {
  return relay.overview(localPaths(), signal)
}

const messages = new Map([
  ['changed', '接続状況が変更されました。中継の状態を確認してください。'],
  ['include', 'ssh -G で固定コマンドを確認できません。~/.ssh/config の Include の優先順位と、ForwardAgent no・ForwardX11 no の設定を確認してください。'],
  ['conflict', '専用設定が変更されているか、更新できません。内容と権限を確認してください。'],
  ['busy', '別の準備処理が進行中です。「更新」を選んで状態を確認してください。'],
  ['failed-init', '管理プロセスを初期化できませんでした。実行権限を確認してください。'],
  ['failed-listener', 'gh の待受状態を確認できません。認証状態、環境の状態、ポートの競合を確認してください。'],
  ['failed-ssh', '中継経由の SSH 確認に失敗しました。通常接続の鍵とユーザー名を確認してください。'],
])

export function fastHandler(backend = relay, client = localClient) {
  return async (request: FastRequest, signal: AbortSignal): Promise<FastResult> => {
    let message = '中継を確認できません。.NET 10 以降のランタイムと同梱 DLL を確認してください。'
    try {
      signal.throwIfAborted()
      const idle = async (restored?: string): Promise<FastResult> => {
        const inventory = await backend.overview?.(localPaths(), signal)
        return { status: 'idle', restored, routes: inventory?.routes, inventory }
      }
      if (request.action === 'restore') {
        const local = localPaths()
        const { alias, revision } = request.route
        message = '対象または設定が変更されました。「更新」を選んで状態を確認してください。'
        if (!local) throw new Error('config')
        await backend.checkRestore(local, alias, revision)
        const current = await backend.inspect(signal)
        if (current) {
          if (current.alias !== alias || current.generation !== request.generation) throw new Error()
          message = '中継の終了を確認できません。設定は変更していません。'
          if (await backend.stop(current.generation, signal, request.onlyIdle)) throw new Error()
        }
        message = '通常設定に戻せません。専用ファイルと権限を確認してください。'
        await backend.switchRoute(local, alias, revision, false, signal)
        return await idle(alias)
      }
      if (request.action === 'stop') {
        message = '終了を確認できません。状態を再確認してください。'
        const session = await backend.stop(request.generation, signal, request.onlyIdle)
        return session ? { status: 'ready', session } : await idle()
      }
      const local = client(signal)
      if (!local.paths?.ssh || !local.run) return { status: 'error', message: 'gh と OpenSSH を確認してください。' }
      const { target } = request
      if (request.action !== 'start' || !validTarget(target) || target.state !== 'Available')
        return { status: 'error', message: '稼働中の環境を選択してください。' }
      const existing = await backend.inspect(signal)
      if (existing) return { status: 'ready', session: existing }
      const alias = hostAlias(target)
      message = '通常接続を先に完了し、専用の .conf、鍵、known_hosts、中継 DLL を確認してください。'
      const before = await backend.prepare(local.paths, alias, target.name)
      message = 'アカウント・環境・SSH 設定を再確認できません。一覧を更新してください。'
      if (!await verifyTarget(local.run, target, signal)) throw new Error('mismatch')
      const config = await backend.prepare(local.paths, alias, target.name)
      if (config.revision !== before.revision) throw new Error('conflict')
      message = '準備結果を確認できません。「更新」を選んで確認し、鍵と gh の状態も確認してください。'
      const session = await backend.launch(local.paths, alias, target.name, config.login, signal)
      try {
        message = '固定コマンドの設定に失敗しました。専用設定と権限を確認してください。'
        const revision = await backend.switchRoute(local.paths, alias, config.revision, true, signal)
        return { status: 'ready', session, route: { alias, revision } }
      } catch (error) {
        try { await backend.stop(session.generation, new AbortController().signal, true) }
        catch { return { status: 'error', message: '設定と中継の終了を確認できません。「更新」を選んで状態を確認してください。' } }
        throw error
      }
    } catch (error) {
      const reason = error instanceof Error ? messages.get(error.message) : undefined
      return { status: 'error', message: reason ?? message }
    }
  }
}
