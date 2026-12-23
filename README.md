# Codespaces for Orca

Orca のサイドバーから GitHub Codespaces を検索・作成・再開できる非公式プラグインです。プルリクエストの URL やレビュー依頼から、対象のブランチを開いた Codespace に接続できます。

## はじめに

Orca 1.4.314 以降と同じプロファイルの Orca CLI、GitHub CLI、OpenSSH を用意します。GitHub CLI は github.com にサインインし、Codespaces を操作できる状態にしてください。

1. Git でこのリポジトリをクローンし、ルートで `python3 scripts/package.py` を実行します。ビルドには Python 3.9 以降と .NET 10 SDK が必要です。
2. `dist/` にできた ZIP を、自分だけが書き込めるフォルダーに展開します。
3. Orca のプラグイン設定で、`orca-plugin.json` のあるフォルダーを開発プラグインとして追加します。コードと要求される権限を確認してから承認してください。
4. 右ペインで「Codespaces」を開き、GitHub アカウントと対象のリポジトリを確認します。

## 接続方法

| 目的 | 手順 |
| --- | --- |
| PR のコードをレビューする | [PR 専用の接続ガイド](plugin/PLAN-B.md) |
| 既存の環境を使う、新規作成する | [Codespaces の操作と SSH 設定](plugin/README.md) |
| ソースからビルドし、テストを実行する | [ビルドと検証](plugin/README.md#ビルドと検証) |

**信頼できる PR と自分専用の端末でのみ使用してください。** PR 専用の接続では Codespace 内でコードが実行され、Orca Server、Codex、Claude Code の準備が行われます。接続前に[利用上の注意](plugin/README.md#接続前に確認すること)をお読みください。

「切断」後も Codespace は稼働し、利用料金が発生する場合があります。作業終了時はファイルを保存し、「切断して停止」または [GitHub の Codespaces 一覧](https://github.com/codespaces) で停止を確認してください。

脆弱性の報告には [SECURITY.md](SECURITY.md) にある非公開窓口をご利用ください。
