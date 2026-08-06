# Jenkins — setup

An Agent Skill that controls a Jenkins CI server through a dependency-free
TypeScript wrapper (`jenkins_api.ts`, run under Bun) around Jenkins' REST API.
`SKILL.md` is what an agent reads when invoking the skill; this README is the
human-facing setup guide.

## 1. Create a Jenkins API token

In Jenkins: click your name (top right) → **Configure** → **API Token** → **Add
new Token** → generate and copy it. The token is tied to your user account.

## 2. Set environment variables

```sh
export JENKINS_BASE_URL="https://ci.example.com"   # no trailing path
export JENKINS_USER="your-jenkins-username"
export JENKINS_API_TOKEN="11xxxxxxxxxxxxxxxxxxxxxxxx"
```

Jenkins API tokens are **user-scoped** — `JENKINS_USER` must be the account the
token belongs to. Token-only auth is rejected.

## 3. Build the job cache

```sh
bun ~/.claude/skills/jenkins/jenkins_api.ts list
```

This recurses all folders, prints every job path, and caches the list to
`~/.cache/skills/jenkins.toml`. Re-run with `--refresh` after jobs are
added/renamed.

## Install the CLI command

`jenkins_api.ts` is a self-contained CLI with a `#!/usr/bin/env bun` shebang.
The skill invokes it as the `jenkins` command, so symlink it onto your `PATH`:

```sh
mkdir -p ~/.local/bin   # ensure it exists and is on your PATH
ln -sf ~/.config/agentic-engineering/skills/jenkins/jenkins_api.ts ~/.local/bin/jenkins
```

Then `jenkins list`, `jenkins status <job>`, etc. work from any directory. (The
script ships executable; if a fresh clone loses the bit, `chmod +x` it first.)

## Permissions

The token's user needs:

| Capability | Why |
|---|---|
| Overall/Read + Job/Read | `list`, `status`, `log` |
| Job/Build | `trigger` |

Grant only what you use — read-only access is enough for everything except
`trigger`.

## Tests

```sh
bun test skills/jenkins/tests/
```

No live Jenkins required; HTTP is mocked.
