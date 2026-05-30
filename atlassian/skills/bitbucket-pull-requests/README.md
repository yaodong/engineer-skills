# bitbucket-pull-requests

A Claude Code skill for working with Bitbucket Cloud pull requests
(`bitbucket.org` remotes). Bundles `bitbucket_api.py`, a stdlib-only Python
wrapper around the Bitbucket Cloud REST API v2.

`SKILL.md` is what Claude reads when invoking the skill — it covers commands,
conventions, and common mistakes. **This README is just the human-facing setup
guide.**

## Setup

### 1. Create a scoped API token

Go to https://id.atlassian.com/manage-profile/security/api-tokens and create
an **API token with scopes** (not a legacy unscoped token).

Required scope:

| Scope | Why |
|---|---|
| `Pull requests: write` (on the target repo) | Create/update/merge/comment on PRs |

The scope must apply to each repo you operate on. A token that can write PRs on
one repo will 403 on a repo it wasn't granted.

### 2. Set environment variables

Add to `~/.zshrc` (or equivalent):

```sh
export ATLASSIAN_EMAIL="you@yourcompany.com"
export BITBUCKET_API_TOKEN="ATATT3x..."
```

| Var | Required | Purpose |
|---|---|---|
| `ATLASSIAN_EMAIL` | yes | Atlassian account email (HTTP Basic username) |
| `BITBUCKET_API_TOKEN` | yes | The scoped API token from step 1 |

`ATLASSIAN_EMAIL` is **shared across Atlassian skills** (e.g. `jira-tickets`,
`confluence-pages`). The API token is product-specific — Bitbucket scopes
differ from JIRA/Confluence scopes, so it needs its own `BITBUCKET_API_TOKEN`.

Unlike the JIRA and Confluence skills, there is no `ATLASSIAN_BASE_URL` or
`ATLASSIAN_CLOUD_ID` — Bitbucket Cloud uses a single fixed API host
(`api.bitbucket.org`), and the workspace + repo slug are auto-parsed from
`git remote get-url origin`.

### 3. (Optional) Verify

```sh
cd /path/to/your/bitbucket/checkout
python3 ~/.claude/skills/bitbucket-pull-requests/bitbucket_api.py list
```

## How it routes requests

Auth is HTTP Basic with `email:token` against the Bitbucket Cloud REST API:

```
https://api.bitbucket.org/2.0/repositories/{workspace}/{repo}/...
```

`{workspace}` and `{repo}` are derived from the `origin` remote of the git
checkout you run the tool from. Run commands from inside the target repo, or
pass `--workspace` / `--repo` explicitly.

## Troubleshooting

| Symptom | Cause | Fix |
|---|---|---|
| `401 Unauthorized` on every call | Token expired/revoked, or wrong email | Recreate the scoped token; verify `ATLASSIAN_EMAIL` |
| `403 Forbidden` on a specific repo | Token missing `Pull requests: write` on that repo, or no repo permission | Grant the scope for that repo; check repo permissions |
| `404 Not Found` on a PR you can see | Token can't see the private repo (wrong scope) | Same as 403 — scope/permission issue |
| `Cannot parse workspace/repo from remote` | Not in a Bitbucket checkout, or unusual remote URL | `cd` into the repo, or pass `--workspace`/`--repo` |
