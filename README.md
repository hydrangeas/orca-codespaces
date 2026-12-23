# Codespaces for Orca

Unofficial GitHub Codespaces panel. Uses Orca’s UI language (Japanese or English, default English).

## Install

Orca 1.4.314+ and its CLI, GitHub CLI, OpenSSH. Optional relay requires .NET 10+.

```sh
gh auth status --hostname github.com
gh auth refresh --hostname github.com --scopes codespace
```

Extract the ZIP privately. In Orca’s plugin settings, add the folder containing `orca-plugin.json` as a development plugin.

## PR review

Enter a PR URL or `owner/repo#number`. Requires an open, same-repository PR and a Linux x64 Codespace.

- Trust the PR and devcontainer before connecting. Setup runs code and installs Orca Server, Codex and Claude Code as needed.
- Use a private device. Process arguments can expose pairing codes. Port registrations persist after disconnecting.
- Save work and **Disconnect and stop** to avoid continued [Codespaces](https://github.com/codespaces) compute charges.

```sh
printenv CODESPACE_NAME
git rev-parse HEAD
git status --short
```

## Build and test

Git checkout, Python 3.9+, .NET 10 SDK, Node.js 24.

```sh
python3 scripts/package.py
cd plugin
orca plugin types .
npx --yes -p typescript@5.9.3 tsc --noEmit
orca plugin check . --json
orca plugin test . --json
```

[Security](SECURITY.md) · [MIT](LICENSE)
