# atlassian skills — setup

Atlassian Cloud skills that share scoped-token auth:

| Skill | Purpose |
|-------|---------|
| `jira-tickets` | Read, update, comment on, transition, and search JIRA Cloud tickets |
| `confluence-pages` | Read, update, comment on, and search Confluence Cloud wiki pages |
| `bitbucket-pull-requests` | Create, view, update, comment on, and merge Bitbucket Cloud pull requests |

Each skill bundles a TypeScript wrapper around its product's REST API,
executed directly via [Bun](https://bun.sh/) (no build step, no runtime
dependencies beyond Bun itself). `SKILL.md` is what Claude reads when invoking
a skill — it covers commands, conventions, and gotchas. This README is the
human-facing setup guide.

**Prerequisite:** Bun 1.0+ on your `PATH`. Install with
`curl -fsSL https://bun.sh/install | bash` or `brew install oven-sh/bun/bun`.

## 1. Create scoped API tokens

Go to <https://id.atlassian.com/manage-profile/security/api-tokens> and create
**API tokens with scopes** (not legacy unscoped tokens).

Tokens are **product-specific** — a JIRA-scoped token won't work against
Confluence or Bitbucket endpoints, and vice versa. Create one token per skill
you use, with the scopes below.

### jira-tickets

| Scope | Why |
|---|---|
| `read:jira-work` | View issues, list transitions, JQL search |
| `write:jira-work` | Create/update issues, comment, transition |
| `read:jira-user` | Resolve `--assignee email@example.com` to accountId (skip if you only ever assign by accountId) |

You do **not** need `manage:jira-project`, `manage:jira-configuration`,
`manage:jira-webhook`, or any `jira-software` scopes — the tool never touches
project config, admin endpoints, or Agile/sprint APIs.

### confluence-pages

| Scope | Why |
|---|---|
| `read:page:confluence` | Read pages, save to Markdown |
| `write:page:confluence` | Update existing pages |
| `read:comment:confluence` | Read footer and inline comments |
| `write:comment:confluence` | Reply to comments |
| `search:confluence` | CQL search (e.g. `creator = currentUser()`) |
| `read:space:confluence` | Show space names/keys in output, list spaces |
| `read:user:confluence` | Resolve author accountIds → display names; reliable "me" lookup |

You do **not** need `delete:*`, `write:space:confluence` / `manage:*`,
`read:attachment:confluence`, or the broad classic scopes
(`read:confluence-content.all`, `write:confluence-content`) — the granular
scopes above are narrower and align with the v2 API. Total: 7 scopes, well
under Atlassian's 50-scope soft limit.

### bitbucket-pull-requests

| Scope | Why |
|---|---|
| `Pull requests: write` (on the target repo) | Create/update/merge/comment on PRs |

The scope must apply to each repo you operate on. A token that can write PRs on
one repo will 403 on a repo it wasn't granted.

## 2. Set environment variables

Add to `~/.zshrc` (or equivalent):

```sh
# Shared across all Atlassian skills
export ATLASSIAN_EMAIL="you@yourcompany.com"
export ATLASSIAN_BASE_URL="https://yourcompany.atlassian.net"   # JIRA + Confluence only

# Product-specific tokens (set the ones you use)
export JIRA_API_TOKEN="ATATT3x..."
export CONFLUENCE_API_TOKEN="ATATT3x..."
export BITBUCKET_API_TOKEN="ATATT3x..."
```

| Var | Used by | Required | Purpose |
|---|---|---|---|
| `ATLASSIAN_EMAIL` | all | yes | Atlassian account email (HTTP Basic username) |
| `ATLASSIAN_BASE_URL` | jira, confluence | yes | Your site URL. Discovers `cloudId` and builds user-facing links |
| `ATLASSIAN_CLOUD_ID` | jira, confluence | no | Override auto-discovered cloudId. Set to skip the discovery call (e.g. air-gapped envs) |
| `JIRA_API_TOKEN` | jira | yes | Scoped JIRA token from step 1 |
| `CONFLUENCE_API_TOKEN` | confluence | yes | Scoped Confluence token from step 1 |
| `BITBUCKET_API_TOKEN` | bitbucket | yes | Scoped Bitbucket token from step 1 |

`ATLASSIAN_EMAIL`, `ATLASSIAN_BASE_URL`, and `ATLASSIAN_CLOUD_ID` are shared.
Bitbucket needs neither `ATLASSIAN_BASE_URL` nor `ATLASSIAN_CLOUD_ID` — it uses
a single fixed API host (`api.bitbucket.org`) and auto-parses the workspace +
repo slug from `git remote get-url origin`.

## 3. Verify

Once the CLI commands are installed (step 4), verify with:

```sh
# jira
jira-tickets view ABC-123

# confluence
confluence-pages view 123456

# bitbucket — run from inside a Bitbucket checkout
bitbucket-pull-requests list
```

(Before installing the symlinks, the equivalent is
`bun ~/.claude/skills/<skill>/<tool>.ts <args>`.)

On first run, the JIRA and Confluence tools fetch your tenant's `cloudId` from
`{ATLASSIAN_BASE_URL}/_edge/tenant_info` and cache it (plus site-specific
field/space data) under `~/.cache/skills/atlassian-{jira,confluence}.toml`
(honors `XDG_CACHE_HOME`). Safe to delete — it's rebuilt on demand.

## 4. Install the CLI commands

Each wrapper is a self-contained CLI with a `#!/usr/bin/env bun` shebang. The
skills invoke them by name (`jira-tickets`, `confluence-pages`,
`bitbucket-pull-requests`), so symlink each onto your `PATH` under a name that
matches its skill directory:

```sh
mkdir -p ~/.local/bin   # ensure it exists and is on your PATH
ln -sf ~/.config/agentic-engineering/skills/jira-tickets/jira_api.ts             ~/.local/bin/jira-tickets
ln -sf ~/.config/agentic-engineering/skills/confluence-pages/confluence_api.ts   ~/.local/bin/confluence-pages
ln -sf ~/.config/agentic-engineering/skills/bitbucket-pull-requests/bitbucket_api.ts ~/.local/bin/bitbucket-pull-requests
```

The symlink name matches the skill name, so `bitbucket-pull-requests list`,
`jira-tickets view ABC-123`, and `confluence-pages view 123456` all work from
any directory. (The scripts ship executable; if a fresh clone loses the bit,
`chmod +x` them first.)

## How requests route

**JIRA & Confluence:** scoped tokens **don't work** against the site URL
(`yourcompany.atlassian.net/rest/...`). They must go through the Atlassian API
gateway, which is handled automatically once `ATLASSIAN_BASE_URL` is set:

```
https://api.atlassian.com/ex/jira/{cloudId}/rest/api/3/...
https://api.atlassian.com/ex/confluence/{cloudId}/wiki/api/v2/...
```

**Bitbucket:** HTTP Basic with `email:token` against the fixed REST host;
`{workspace}` and `{repo}` come from the `origin` remote of the checkout you
run the tool from:

```
https://api.bitbucket.org/2.0/repositories/{workspace}/{repo}/...
```

## Troubleshooting

| Symptom | Cause | Fix |
|---|---|---|
| `401 Unauthorized` on every call | Legacy (unscoped) token, or wrong email | Create a scoped token; verify `ATLASSIAN_EMAIL` |
| `403 Forbidden` on a specific project/space/repo | Account lacks permission, or token missing a scope | Check permissions; verify token scopes for that product |
| `404` on an item you can see in the browser | Token can't see the project/repo (scope/permission) | Same as 403 |
| `cloudId discovery failed` (jira/confluence) | `ATLASSIAN_BASE_URL` wrong or site unreachable | Confirm the URL is your `*.atlassian.net` site, not the API gateway |
| `409 Conflict` on a Confluence update | Page changed between fetch and write | Re-run the update so the tool reads the current version |
| `Cannot parse workspace/repo from remote` (bitbucket) | Not in a Bitbucket checkout, or unusual remote URL | `cd` into the repo, or pass `--workspace`/`--repo` |
