// Worker results can outlive a panel. Keep messages JSON-safe and select the
// language in the receiving panel, including when it reattaches to a session.
export type Message = { en: string, ja: string }

function pair(en: string, ja: string): Message {
  return { en, ja }
}

export function combine(...parts: (Message | '')[]): Message {
  const messages = parts.filter((part): part is Message => !!part)
  return pair(messages.map(m => m.en).join(' '), messages.map(m => m.ja).join(''))
}

export const msg = {
  // windows.mjs
  unsupportedOs: pair(
    'This operating system is not supported.',
    'この OS はサポートされていません。'),
  installGh: pair(
    'Install GitHub CLI on this device, check your PATH, then restart Orca.',
    'この端末に GitHub CLI をインストールし、PATH を確認してから Orca を再起動してください。'),

  // worker.ts
  shutdownNeedsGh: pair(
    'Stopping a Codespace requires GitHub CLI. Check your settings.',
    '停止するには GitHub CLI が必要です。設定を確認してください。'),
  updateOrca: pair(
    'Update Orca. Host API 1.2 or later is required.',
    'Orca を更新してください。Host API 1.2 以降が必要です。'),

  // github.ts
  accountChanged: pair(
    'The active account changed. Check the account again.',
    '認証先が変更されました。アカウントを再確認してください。'),
  checkAuth: pair(
    'Run gh auth status --hostname github.com on this device to check your sign-in status, then try connecting again.',
    'この端末で gh auth status --hostname github.com を実行して認証状態を確認し、接続を再試行してください。'),
  ghVersion: pair(
    'GH-VERSION · This version of gh does not support --slurp. Update GitHub CLI on this device.',
    'GH-VERSION · gh は --slurp に対応していません。この端末の GitHub CLI を更新してください。'),
  ghForbidden: pair(
    'HTTP 403 · Access denied. Check account permissions and organization restrictions.',
    'HTTP 403 · アクセスが拒否されました。対象アカウントの権限と組織の利用制限を確認してください。'),
  ghNotFound: pair(
    'HTTP 404 · The API endpoint could not be found or accessed.',
    'HTTP 404 · 対象の API が見つからないか、アクセスできません。'),
  ghLimit: pair(
    'GH-LIMIT · API rate limit reached. Try again later.',
    'GH-LIMIT · API の利用制限に達しました。時間をおいて再試行してください。'),
  ghTimeout: pair(
    'GH-TIMEOUT · The request timed out. Try again.',
    'GH-TIMEOUT · 時間内に応答がありませんでした。再試行してください。'),
  ghNetwork: pair(
    'GH-NETWORK · Cannot connect to GitHub. Check your network and proxy settings.',
    'GH-NETWORK · GitHub に接続できません。ネットワークやプロキシの設定を確認してください。'),
  ghSize: pair(
    'GH-SIZE · The list response was too large. Fetching stopped.',
    'GH-SIZE · 一覧の応答が大きすぎるため、取得を中止しました。'),
  ghOwner: pair(
    'GH-OWNER · Could not verify the owner. Check the active account.',
    'GH-OWNER · 所有者を照合できません。認証先を再確認してください。'),
  ghPage: pair(
    'GH-PAGE · Unexpected page format.',
    'GH-PAGE · ページの形式が想定と異なります。'),
  ghCount: pair(
    'GH-COUNT · The item count does not match. Fetch the list again.',
    'GH-COUNT · 取得件数が一致しません。再取得してください。'),
  ghList: pair(
    'GH-CLI · Could not fetch the list. Check the gh version and sign-in status on this device.',
    'GH-CLI · 一覧の取得に失敗しました。この端末で gh のバージョンと認証状態を確認してください。'),
  ghJson: pair(
    'GH-JSON · Could not read the list response as JSON.',
    'GH-JSON · 一覧の応答を JSON として読み取れません。'),
  ghItem: pair(
    'GH-ITEM · Could not read the Codespace details.',
    'GH-ITEM · 環境の情報を読み取れません。'),

  // provision.ts
  confirmRepo: pair(
    'Specify owner/repo and confirm creation.',
    '所有者/リポジトリ名を指定して、作成を確認してください。'),
  repoExists: pair(
    'A Codespace already exists. Refresh the list to reuse it.',
    '既存の環境があります。一覧を更新して再利用してください。'),
  checkRepo: pair(
    'Check the repository name and availability.',
    'リポジトリ名と利用状態を確認してください。'),
  createCancelled: pair(
    'Creation canceled. Check your account.',
    '作成を中止しました。アカウントを確認してください。'),
  repoAccess: pair(
    'Could not verify the repository and account. Check your access.',
    'リポジトリとアカウントを確認できません。アクセス権を確認してください。'),
  alreadyRequested: pair(
    'Creation already requested. Check the list on GitHub before trying again.',
    '作成はすでに要求済みです。再送せずに GitHub の一覧を確認してください。'),
  creationDenied: pair(
    'GitHub declined the request. Check your permissions, quota, and organization settings.',
    'GitHub が作成を拒否しました。権限、利用枠、組織の設定を確認してください。'),

  // delete.ts
  workspaceChanged: pair(
    'Could not verify that this PR has no other workspace. Keep the Codespace or try again.',
    '同じ PR のワークスペースが他にないことを確認できませんでした。Codespace を残すか、もう一度お試しください。'),
  deleteConnected: pair(
    'Disconnect and stop any relay for this Codespace before deleting it.',
    'この Codespace の接続を解除し、リレーを停止してから削除してください。'),
  deleteChanged: pair(
    'The Codespace changed. Review its current status before deleting.',
    'Codespace の状態が変わりました。削除前にもう一度確認してください。'),
  deleteFailed: pair(
    'GitHub rejected the deletion request. Check the Codespace status and your permissions.',
    'GitHub が削除を拒否しました。Codespace の状態と権限を確認してください。'),

  // connection.ts
  accountOrSpaceChanged: pair(
    'The account or Codespace changed. Check the account and list again.',
    '認証先または環境が変更されました。アカウントと一覧を再確認してください。'),
  checkHome: pair(
    'Check OpenSSH and your home directory.',
    'OpenSSH とホームフォルダーを確認してください。'),
  targetUnknown: pair(
    'Could not verify the target. Refresh the list.',
    '対象を照合できません。一覧を更新してください。'),
  resumeUnknown: pair(
    'Could not confirm the result. Refresh the list to check the status without resubmitting.',
    '再開結果を確認できません。再送せずに一覧を更新し、状態を確認してください。'),
  sshGeneration: pair(
    'Could not generate the SSH configuration. Check gh and the SSH server in the Codespace. If sshd is missing, ask an administrator to add the sshd feature to devcontainer.json and rebuild.',
    'SSH 設定を生成できません。gh と環境の SSH サーバーを確認してください。sshd がない場合は、管理者に devcontainer.json への sshd Feature の追加と再ビルドを依頼してください。'),
  sshValidation: pair(
    'Could not verify the SSH target, key, or ProxyCommand. Configuration not saved.',
    'SSH 設定の対象、鍵、ProxyCommand を検証できません。保存を中止しました。'),
  sshWrite: pair(
    'Check for file conflicts, write permissions, or ssh -G validation errors. Existing files will not be overwritten.',
    '専用ファイルの競合、書き込み権限、または ssh -G による検証でエラーが発生しました。既存ファイルは上書きしません。'),
  busy: pair(
    'Another operation is in progress. Wait for it to finish.',
    '別の操作を実行中です。完了するまでお待ちください。'),

  // fast.ts
  relayChanged: pair(
    'The connection changed. Check the relay status.',
    '接続状況が変更されました。中継の状態を確認してください。'),
  checkInclude: pair(
    'ssh -G could not verify the pinned command. Check Include order in ~/.ssh/config and make sure ForwardAgent and ForwardX11 are both set to no.',
    'ssh -G で固定コマンドを確認できません。~/.ssh/config の Include の優先順位と、ForwardAgent no・ForwardX11 no の設定を確認してください。'),
  relayConflict: pair(
    'The dedicated configuration changed or could not be updated. Check its contents and permissions.',
    '専用設定が変更されているか、更新できません。内容と権限を確認してください。'),
  relayBusy: pair(
    'Another setup is in progress. Select Refresh to check the status.',
    '別の準備処理が進行中です。「更新」を選んで状態を確認してください。'),
  relayInit: pair(
    'Could not start the manager. Check execute permissions.',
    '管理プロセスを初期化できませんでした。実行権限を確認してください。'),
  relayListener: pair(
    'Could not verify the gh listener. Check authentication, Codespace status, and port conflicts.',
    'gh の待受状態を確認できません。認証状態、環境の状態、ポートの競合を確認してください。'),
  relaySsh: pair(
    'SSH verification through the relay failed. Check the standard SSH key and username.',
    '中継経由の SSH 確認に失敗しました。通常接続の鍵とユーザー名を確認してください。'),
  relayUnavailable: pair(
    'Could not verify the relay. Check the Node.js runtime (24 or later).',
    '中継を確認できません。Node.js 24 以降 を確認してください。'),
  relayStale: pair(
    'The target or configuration changed. Select Refresh to check the status.',
    '対象または設定が変更されました。「更新」を選んで状態を確認してください。'),
  relayStopFailed: pair(
    'Could not confirm that the relay stopped. The configuration is unchanged.',
    '中継の終了を確認できません。設定は変更していません。'),
  relayRestoreFailed: pair(
    'Could not restore standard settings. Check the dedicated files and permissions.',
    '通常設定に戻せません。専用ファイルと権限を確認してください。'),
  stopUnknown: pair(
    'Could not confirm shutdown. Check the status again.',
    '終了を確認できません。状態を再確認してください。'),
  checkGhSsh: pair(
    'Check gh and OpenSSH.',
    'gh と OpenSSH を確認してください。'),
  selectRunning: pair(
    'Select a running Codespace.',
    '稼働中の環境を選択してください。'),
  firstConnectionRequired: pair(
    'Complete a standard connection first. Check the dedicated .conf file, key, known_hosts, and Node.js installation.',
    '通常接続を先に完了し、専用の .conf、鍵、known_hosts、Node.js を確認してください。'),
  relayVerify: pair(
    'Could not recheck the account, Codespace, and SSH configuration. Refresh the list.',
    'アカウント・環境・SSH 設定を再確認できません。一覧を更新してください。'),
  relaySetupFailed: pair(
    'Could not confirm setup. Select Refresh and check the key and gh.',
    '準備結果を確認できません。「更新」を選んで確認し、鍵と gh の状態も確認してください。'),
  pinFailed: pair(
    'Could not set the pinned command. Check the dedicated configuration and permissions.',
    '固定コマンドの設定に失敗しました。専用設定と権限を確認してください。'),
  relayCleanupFailed: pair(
    'Could not confirm the configuration or relay shutdown. Select Refresh to check the status.',
    '設定と中継の終了を確認できません。「更新」を選んで状態を確認してください。'),

  // review.ts
  invalidPr: pair(
    'Check the PR reference and confirm the action.',
    'PR の指定内容と確認操作を確認してください。'),
  unsupportedPr: pair(
    'This preview supports only open PRs from the same repository.',
    '試験版では、同一リポジトリのオープン中の PR のみ対応しています。'),
  reviewCancelled: pair(
    'The active account changed or the operation was canceled.',
    '認証先が変更されたか、処理が中止されました。'),
  prUpdated: pair(
    'The PR was updated. Check it again.',
    'PR が更新されました。再確認してください。'),
  refreshAfterStart: pair(
    'Refresh the list once the Codespace is running.',
    '対象の起動後に、一覧を更新してください。'),
  pathUnknown: pair(
    'Could not verify the target path.',
    '対象のパスを確認できません。'),
  reviewMismatch: pair(
    'HEAD or the PR changed. Do not start the review.',
    'HEAD または PR が変更されています。レビューを開始しないでください。'),
  reviewExists: pair(
    'The PR changed or a Codespace already exists. Check again.',
    'PR が更新されたか、環境がすでに存在します。再確認してください。'),
  reviewPending: pair(
    'Request already sent. Check the creation status on GitHub.',
    '送信済みです。GitHub で作成状況を確認してください。'),
  reviewDenied: pair(
    'Creation denied. Check your permissions, quota, and organization restrictions.',
    '作成が拒否されました。権限、利用枠、組織の制限を確認してください。'),
  reviewUnknown: pair(
    'Could not confirm the result. Check the list on GitHub without resubmitting.',
    '結果を確認できません。再送せずに GitHub の一覧を確認してください。'),
  reviewFailed: pair(
    'PR or SSH verification failed. Do not start work.',
    'PR または SSH の確認に失敗しました。作業を開始しないでください。'),
  requestsFailed: pair(
    'Could not fetch review requests. Check the active account and search permissions.',
    'レビュー依頼を取得できません。認証先と検索権限を確認してください。'),

  // desktop.mjs
  switchFailed: pair(
    'Could not confirm the switch. Try again with Open workspace.',
    '切り替えを確認できません。「ワークスペースを開く」から再試行できます。'),
  selectionChanged: pair(
    'Workspace switching stopped because the selection changed.',
    '選択先が変更されたため、切り替えを終了しました。'),
  linksRemoved: pair(
    'Removed the agent links. The packages and sign-ins are unchanged.',
    'エージェントのリンクを削除しました。パッケージと認証情報は残っています。'),
  unlinkUnknown: pair(
    'Could not confirm removal. Check ~/.local/bin in the Codespace.',
    '削除を確認できません。Codespace の ~/.local/bin を確認してください。'),

  // unregister.mjs
  registrationChanged: pair(
    'The registration or connection changed. Fetch candidates again.',
    '登録内容または接続状態が変更されました。候補を再取得してください。'),
  removalUnknown: pair(
    'Could not confirm removal. Fetch candidates again or check Remote Orca Servers in Settings.',
    '登録解除の結果を確認できません。候補を再取得するか、設定の「リモート Orca サーバー」を確認してください。'),
  portUnverified: pair(
    'Could not verify that the old port was unused. Registration kept.',
    '旧ポートが未使用であることを確認できないため、登録を解除しませんでした。'),

  // session.mjs
  inUse: pair(
    'Another connection is using this Codespace. Disconnect it before reconnecting.',
    'この環境は別の接続で使用中です。切断してから再接続してください。'),
  nameMissing: pair(
    'Could not get CODESPACE_NAME from SSH or the login shell.',
    'SSH とログインシェルのどちらからも CODESPACE_NAME を取得できません。'),
  nameMismatch: pair(
    'The remote Codespace name does not match the selected Codespace.',
    '接続先の Codespace 名が、選択した環境と一致しません。'),
  rootMissing: pair(
    'The repository folder is missing from /workspaces.',
    '対象リポジトリのフォルダーが /workspaces にありません。'),
  rootGit: pair(
    'Git could not verify the working directory. Check ownership and permissions.',
    'Git で作業フォルダーを確認できません。所有者とアクセス権を確認してください。'),
  rootMismatch: pair(
    'The Git root does not match the target directory.',
    'Git のルートが対象フォルダーと一致しません。'),
  gitMissing: pair(
    'Git was not found in the Codespace.',
    'Codespace で Git が見つかりません。'),
  gitTimeout: pair(
    'Git timed out in the Codespace.',
    'Codespace の Git が時間内に応答しませんでした。'),
  headGit: pair(
    'Could not read HEAD in the Codespace.',
    'Codespace の HEAD を取得できません。'),
  headMismatch: pair(
    'HEAD in the Codespace does not match the latest commit on the PR.',
    'Codespace の HEAD が PR の最新コミットと一致しません。'),
  originGit: pair(
    'Could not read origin.',
    'origin の取得に失敗しました。'),
  originMismatch: pair(
    'The origin repository does not match or the URL format is unsupported.',
    'origin が対象リポジトリと異なるか、URL 形式がサポートされていません。'),
  statusGit: pair(
    'Could not check for uncommitted changes.',
    '未コミットの変更を確認できません。'),
  untracked: pair(
    'Untracked files found. They will not be deleted automatically.',
    '未追跡ファイルがあります。自動削除は行いません。'),
  dirty: pair(
    'Tracked files, the index, or submodules have changes. Your changes will be kept.',
    '追跡対象ファイル、ステージ、またはサブモジュールに変更があります。変更は保持されます。'),
  checkout: pair(
    'Unexpected error while checking the working directory.',
    '作業フォルダーの確認中に予期しないエラーが発生しました。'),
  platform: pair(
    'Linux x64 is required.',
    'Linux x64 が必要です。'),
  install: pair(
    'Could not download or verify the server.',
    'Server の取得または検証に失敗しました。'),
  serve: pair(
    'Could not start the server.',
    'Server の起動に失敗しました。'),
  remoteFailure: pair(
    'Remote environment check failed.',
    'リモート環境の検査に失敗しました。'),
  checking: pair(
    'Please wait for the check to finish, then try again.',
    '確認中です。少し待ってから、もう一度お試しください。'),
  switchUnknown: pair(
    'Could not confirm the switch. You are still connected.',
    '切り替えを確認できません。接続は維持されています。'),
  disconnectingAndStopping: pair(
    'Disconnecting and stopping',
    '切断して停止中'),
  disconnecting: pair(
    'Disconnecting',
    '接続を終了中'),
  checkRegistration: pair(
    'A new pairing may still grant full access. Check Remote Orca Servers in Orca settings.',
    '新しいペアリングのフルアクセス権が残っている可能性があります。Orca の設定でリモートサーバーの登録状況を確認してください。'),
  checkingStop: pair(
    'Checking for shutdown',
    '停止を確認中'),
  stopUnconfirmed: pair(
    'Disconnected, but could not confirm shutdown. Check the Codespace status on GitHub.',
    '切断しましたが、停止を確認できません。GitHub で稼働状況を確認してください。'),
  checkSsh: pair(
    'Check OpenSSH.',
    'OpenSSH を確認してください。'),
  checkingPr: pair(
    'Checking the PR and existing Codespaces',
    'PR と既存の環境を確認中'),
  prOrSpaceChanged: pair(
    'The PR or Codespace changed. Refresh the list.',
    'PR または環境が変更されました。一覧を更新してください。'),
  creating: pair(
    'Creating a dedicated Codespace',
    '専用環境を作成中'),
  stopped: pair(
    'The Codespace stopped. Select Resume.',
    '環境が停止しました。「再開」を選択してください。'),
  resuming: pair(
    'Resuming the dedicated Codespace',
    '専用環境を再開中'),
  starting: pair(
    'Waiting for the Codespace to start',
    'Codespace の起動待ち'),
  startTimeout: pair(
    'Startup timed out. Refresh the list without creating another Codespace.',
    '起動待ちがタイムアウトしました。再作成せずに一覧を更新してください。'),
  tunnel: pair(
    'Preparing a dedicated tunnel',
    '専用トンネルを準備中'),
  checkingRegistration: pair(
    'Checking existing Orca registrations',
    'Orca の既存登録を確認中'),
  unknownRegistration: pair(
    'Could not verify the Orca registration. Connection canceled to avoid duplicates.',
    'Orca の登録先を照合できません。重複登録を避けるため、接続を中止しました。'),
  hostKey: pair(
    'Checking the SSH host key',
    'SSH ホスト鍵を照合中'),
  hostKeyFailed: pair(
    'Could not get the SSH host key or it differs from the saved key. Connection canceled.',
    'SSH ホスト鍵を取得できないか、保存済みの鍵と一致しません。接続を中止しました。'),
  portBusy: pair(
    'The dedicated port is in use. Close the other connection.',
    '専用ポートが使用中です。別の接続を終了してください。'),
  preparingServer: pair(
    'Checking HEAD and preparing Orca Server',
    'HEAD を照合し、Orca Server を準備中'),
  disconnected: pair(
    'Connection lost. Check the status on GitHub.',
    '接続が切れました。GitHub で状態を確認してください。'),
  startingServer: pair(
    'Starting Orca Server',
    'Orca Server を起動中'),
  pairing: pair(
    'Pairing and registering the workspace',
    'ペアリングしてワークスペースを登録中'),
  reconnecting: pair(
    'Reconnecting with the saved pairing',
    '保存済みのペアリングで再接続中'),
  finalCheck: pair(
    'Running final checks',
    '最終照合中'),
  destinationChanged: pair(
    'The connection target changed.',
    '接続先の状態が変更されました。'),
  prChanged: pair(
    'PR changes detected. Check again.',
    'PR の変更を検出しました。再確認してください。'),
  operationFailed: pair(
    'Operation failed.',
    '処理に失敗しました。'),
  refreshTarget: pair(
    'The target or list changed. Check again.',
    '接続先または一覧が変更されました。再確認してください。'),
  selected: pair(
    'Target workspace selected.',
    '対象のワークスペースを選択しました。'),
  resultUnknown: pair(
    'Could not confirm the result. Check permissions and the connection, then fetch the list again.',
    '操作結果を確認できません。権限と接続状態を確認してから、一覧を再取得してください。'),
  confirmRequired: pair(
    'Confirmation required.',
    '確認が必要です。'),
  checkingCli: pair(
    'Checking Orca CLI',
    'Orca CLI を確認中'),

  // orca-cli.mjs
  launcher: pair(
    'Check the Orca CLI launcher.',
    'Orca の CLI ランチャーを確認してください。'),
  cliMissing: pair(
    'The launcher could not find the app or CLI.',
    'ランチャーがアプリ本体または CLI を見つけられません。'),
  denied: pair(
    'Access denied.',
    'アクセスが拒否されました。'),
  unsupportedCommand: pair(
    'Unsupported command. Check your Orca version.',
    'このコマンドはサポートされていません。Orca のバージョンを確認してください。'),
  profile: pair(
    'Check your profile.',
    'プロファイルを確認してください。'),
  commandFailed: pair(
    'Command failed.',
    'コマンドに失敗しました。'),
  noResponse: pair(
    'Could not verify the response.',
    '応答を確認できません。'),
  invalidList: pair(
    'Unexpected environment list format.',
    '環境一覧の形式が想定と異なります。'),
  cliChecked: pair(
    'Orca CLI check complete',
    'Orca CLI の確認が完了しました'),
  cliInit: pair(
    'Orca CLI [INIT] Initialization failed.',
    'Orca CLI [INIT] 初期化に失敗しました。'),
}

export function verified(name: string, root: string, sha: string) {
  return pair(`PR and HEAD match in ${name} at ${root} (${sha})`, `${name} の ${root} で PR と HEAD が一致しました ${sha}`)
}

export function submitted(name: string) {
  return pair(
    `Creation of ${name} accepted. Once it is running, check the PR again and verify HEAD.`,
    `${name} の作成を受け付けました。環境の稼働後に PR を再確認し、HEAD を照合してください。`)
}

export function checkingTool(name: string) {
  return pair(`Checking ${name} and installing it if missing`, `${name} を確認中（未導入の場合はインストール）`)
}

export function prefixed(prefix: string, detail: Message) {
  return pair(prefix + detail.en, prefix + detail.ja)
}

export function cliError(source: string | undefined, reason: string, detail: Message) {
  return pair(
    `Orca CLI [${source ?? 'not found'} / ${reason}] ${detail.en}`,
    `Orca CLI [${source ?? '未検出'} / ${reason}] ${detail.ja}`)
}

export function preflightError(reason: Message) {
  return pair(`${reason.en} No Codespace was created or resumed.`, `${reason.ja} Codespace の作成・再開は行っていません。`)
}

export function sessionError(step: Message, reason: Message) {
  return pair(
    `${step.en} · ${reason.en} Check the Codespace status on GitHub.`,
    `${step.ja} · ${reason.ja.replace(/。$/, '')}。GitHub で稼働状況を確認してください。`)
}

export function registrationRemoved(name: string) {
  return pair(`Removed the registration for ${name}.`, `${name} の登録を解除しました。`)
}

export function legacySummary(removals: number, visibility: number, blocked: string[]) {
  const notes = []
  if (removals) notes.push(pair(`Registrations to remove: ${removals}`, `登録解除の候補: ${removals} 件`))
  if (visibility) notes.push(pair(`Visibility changes: ${visibility}`, `表示変更の候補: ${visibility} 件`))
  if (!notes.length) notes.push(pair('No old connections to clean up.', '整理できる旧接続先はありません。'))
  if (blocked.length) notes.push(pair(
    `Unverified registrations (no actions available): ${blocked.join(', ')}`,
    `照合できない旧登録（操作不可）: ${blocked.join('、')}`))
  return pair(notes.map(m => m.en).join(' · '), notes.map(m => m.ja).join(' · '))
}
