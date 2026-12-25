# Codespaces for Orca

Unofficial GitHub Codespaces panel for Orca. English and Japanese follow Orca’s language setting.

## Install

Orca 1.4.314+ with its CLI, GitHub CLI and OpenSSH. Fast connections also require Node.js 24+ on the desktop.

In **Settings → Plugins**, search for `hydrangeas.codespaces`. For offline installation, extract `orca-codespaces-<version>.zip` from [Releases](https://github.com/hydrangeas/orca-codespaces/releases) to a private folder. Choose **Add plugin → From a folder…** and select the directory containing `orca-plugin.json`.

Before upgrading from a development build, save your work, stop the relay, restore standard SSH settings and remove the old development folder from Orca.

```sh
gh auth status --hostname github.com
gh auth refresh --hostname github.com --scopes codespace
node --version
```

## Connect

Enter `owner/repo` to find or create a Codespace. For fast connections, complete a standard SSH connection first. An unused relay exits after five minutes. Restore standard SSH settings before uninstalling.

A workspace created from a PR task fills in its PR URL when focused. Otherwise, enter a PR URL or `owner/repo#number` for an open, same-repository PR in a Linux x64 Codespace.

- Trust the PR and devcontainer before connecting. Setup runs code and installs Orca Server, Codex and Claude Code as needed.
- Use a private device. Process arguments can expose pairing codes. Port registrations persist after disconnecting.
- Save work and **Disconnect and stop** to avoid continued [Codespaces](https://github.com/codespaces) compute charges.

## Delete

Use the trash button on a PR row or expand another Codespace to find it. Disconnect and stop any relay first. The panel checks GitHub’s status without starting a stopped Codespace. Back up local-only files and agent session history before deleting, even if Git shows no changes. Deletion is permanent.

After the first fetch, the plugin saves workspace IDs, host IDs and linked PR references in Orca’s plugin storage for the current GitHub account. When you connect from a workspace linked to that PR, a verified review session records the repository and Codespace IDs before switching workspaces. Removing the last workspace linked to a PR can show **Keep** and **Delete** at the top of the panel, including the next time you open it. Only that recorded, disconnected PR Codespace qualifies. A matching name or PR number alone is insufficient. **Keep** dismisses that question permanently. You can still delete the Codespace from the list. Clearing the panel’s history also clears saved links and pending questions.

If Orca missed a removal event, the plugin checks saved local worktree identities against a complete workspace list. Paired servers require a removal event because losing contact with a server can hide its workspaces. If Orca cannot verify the links, use the list to review the Codespace manually.

## Verify and package

Run these commands from a clean Git checkout with Node.js 24, Python 3.9+ and the Orca CLI.

```sh
orca plugin types .
npx --yes -p typescript@5.9.3 tsc --noEmit
orca plugin validate .
orca plugin check . --json
orca plugin test . --json
python3 scripts/package.py
(cd dist && sha256sum -c SHA256SUMS)
```

## Release

After merging to `main`, run **Actions → Verify and release → Run workflow** on `main`. Enter the manifest version without the `v` prefix. Each release requires a new version.

[Security](SECURITY.md) · [MIT](LICENSE)
