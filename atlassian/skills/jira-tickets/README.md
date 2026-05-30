# jira-tickets

A Claude Code skill for working with JIRA Cloud tickets (`*.atlassian.net`).
Bundles `jira_api.py`, a stdlib-only Python wrapper around the JIRA Cloud REST
API v3 that handles Markdown ↔ ADF conversion.

`SKILL.md` is what Claude reads when invoking the skill — it covers commands,
conventions, and the one-ticket-per-invocation safety rule. **This README is
just the human-facing setup guide.**

## Setup

### 1. Create a scoped API token

Go to https://id.atlassian.com/manage-profile/security/api-tokens and create
an **API token with scopes** (not a legacy unscoped token).

Required scopes:

| Scope | Why |
|---|---|
| `read:jira-work` | View issues, list transitions, JQL search |
| `write:jira-work` | Create/update issues, comment, transition |
| `read:jira-user` | Resolve `--assignee email@co.com` to accountId (skip if you only ever assign by accountId) |

You do **not** need `manage:jira-project`, `manage:jira-configuration`,
`manage:jira-webhook`, or any `jira-software` scopes — the tool never touches
project config, admin endpoints, or Agile/sprint APIs.

### 2. Set environment variables

Add to `~/.zshrc` (or equivalent):

```sh
export ATLASSIAN_BASE_URL="https://yourcompany.atlassian.net"
export ATLASSIAN_EMAIL="you@yourcompany.com"
export JIRA_API_TOKEN="ATATT3x..."
```

| Var | Required | Purpose |
|---|---|---|
| `ATLASSIAN_BASE_URL` | yes | Your site URL. Used to discover `cloudId` and to build user-facing `/browse/...` links |
| `ATLASSIAN_EMAIL` | yes | Atlassian account email (HTTP Basic username) |
| `JIRA_API_TOKEN` | yes | The scoped API token from step 1 |
| `ATLASSIAN_CLOUD_ID` | no | Override auto-discovered cloudId. Set this to skip the discovery call (e.g. air-gapped envs) |

`ATLASSIAN_BASE_URL`, `ATLASSIAN_EMAIL`, and `ATLASSIAN_CLOUD_ID` are **shared
across Atlassian skills** (e.g. `confluence-pages`). The API token is
product-specific — JIRA needs `JIRA_API_TOKEN`, Confluence needs its own
`CONFLUENCE_API_TOKEN`.

### 3. (Optional) Verify

```sh
python3 ~/.claude/skills/jira-tickets/jira_api.py view ABC-123
```

On first run the tool fetches your tenant's `cloudId` from
`{ATLASSIAN_BASE_URL}/_edge/tenant_info` and caches it in `.cache.toml` next to
the script.

## How it routes requests

Scoped API tokens **don't work** against the site URL
(`yourcompany.atlassian.net/rest/api/3/...`). They must go through the
Atlassian API gateway:

```
https://api.atlassian.com/ex/jira/{cloudId}/rest/api/3/...
```

This is handled automatically — you only need to set `ATLASSIAN_BASE_URL`.

## Troubleshooting

| Symptom | Cause | Fix |
|---|---|---|
| `401 Unauthorized` on every call | Using a legacy (unscoped) token | Create a scoped token with the scopes above |
| `403 Forbidden` on a specific project | Account lacks permission, or token missing a scope | Check the project's permission scheme; verify token scopes |
| `cloudId discovery failed` | `ATLASSIAN_BASE_URL` wrong or site unreachable | Confirm the URL is your `*.atlassian.net` site, not the API gateway |
| `404` on a ticket you can see in the browser | Token can't see the project | Same as 403 — permission/scope issue |
