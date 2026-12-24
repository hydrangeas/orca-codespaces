# Codespaces for Orca

Unofficial GitHub Codespaces panel for Orca. English and Japanese follow Orca’s language setting.

## Install

Orca 1.4.314+ with its CLI, GitHub CLI and OpenSSH. Fast connections also require Node.js 24+ on the desktop.

In **Settings → Plugins**, search for [`hydrangeas.codespaces`](https://orca.dev/plugins/hydrangeas/orca-codespaces). For offline installation, extract `orca-codespaces-<version>.zip` from [Releases](https://github.com/hydrangeas/orca-codespaces/releases) to a private folder. Choose **Add plugin → From a folder…** and select the directory containing `orca-plugin.json`.

Before upgrading from a development build, save your work, stop the relay, restore standard SSH settings and remove the old development folder from Orca.

```sh
gh auth status --hostname github.com
gh auth refresh --hostname github.com --scopes codespace
node --version
```

## Connect

Enter `owner/repo` to find or create a Codespace. Fetching the list opts in to GitHub CLI refreshes. Refreshes do not start SSH. For fast connections, complete a standard SSH connection first.

Enter a PR URL or `owner/repo#number` for an open, same-repository PR in a Linux x64 Codespace.

- **Trust the PR and devcontainer first.** Connecting sends a Python script over SSH to check the checkout, start Orca Server and install missing Codex and Claude Code tools. Downloads from GitHub and npm are pinned by size and digest. Code in the Codespace runs as your remote user.
- **Use a private device.** The first connection pairs Orca with the remote runtime over a loopback tunnel. The public CLI takes the pairing code as a process argument. Orca retains full access to that runtime when reconnected. Reuse does not issue a new code.
- Disconnecting closes the tunnel and server. Terminals, other processes and charges can continue. Save work and use **Disconnect and stop** to stop the [Codespace](https://github.com/codespaces).

## Before uninstalling

1. In the connected PR’s **Connection details → Remove agent links**, confirm the listed `~/.local/bin` links. Only unchanged links created since v1.0.1 are eligible. Packages remain in `~/.local/share/orca-pr-agents` and server files in `~/.cache/orca-pr-server` inside the Codespace. Inspect older links manually. Reconnecting can install tools again.
2. Disconnect and remove the saved PR server in **Settings → Remote Orca Servers**. Restore standard SSH settings in the panel before removing the plugin. The fast relay exits on worker shutdown or after five idle minutes.
3. For retired hosts, remove their SSH entries, corresponding `Include` lines and matching `~/.ssh/orca-cs-*` configuration and host key files. Keep the shared `codespaces.auto` key. The relay uses `~/.ssh/.orca-relay-dir` while active.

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
