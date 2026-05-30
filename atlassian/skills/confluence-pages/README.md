# confluence-pages

A Claude Code skill for working with Confluence Cloud wiki pages
(`*.atlassian.net/wiki`). Bundles `confluence_api.py`, a stdlib-only Python
wrapper around the Confluence Cloud REST API v2 that handles Markdown <-> storage
format conversion.

`SKILL.md` is what Claude reads when invoking the skill — it covers commands,
conventions, and the one-page-per-invocation safety rule. **This README is just
the human-facing setup guide.**

## Capabilities

- Read a page and render it as Markdown
- Save a page body to a Markdown file
- Replace an existing page body and optionally retitle it
- Read footer comments and inline comments
- Add top-level footer comments and reply to footer comments
- Search pages with CQL

No deletes. No admin operations. No attachment uploads.

## Setup

### 1. Create a scoped API token

Go to https://id.atlassian.com/manage-profile/security/api-tokens and create
an **API token with scopes** (not a legacy unscoped token).

Required scopes:

| Scope | Why |
|---|---|
| `read:page:confluence` | Read pages, save to Markdown |
| `write:page:confluence` | Update existing pages |
| `read:comment:confluence` | Read footer and inline comments |
| `write:comment:confluence` | Reply to comments |
| `search:confluence` | CQL search (e.g. `creator = currentUser()`) |
| `read:space:confluence` | Show space names/keys in output, list spaces |
| `read:user:confluence` | Resolve author accountIds → display names; reliable "me" lookup |

You do **not** need:

- `delete:*` — no destructive operations
- `write:space:confluence` / `manage:*` — no admin
- `read:attachment:confluence` — no file downloads
- the broad classic scopes (`read:confluence-content.all`, `write:confluence-content`) — granular scopes above are narrower and align with the v2 API

Total: 7 scopes. Well under Atlassian's 50-scope soft limit.

### 2. Set environment variables

Add to `~/.zshrc` (or equivalent):

```sh
export ATLASSIAN_BASE_URL="https://yourcompany.atlassian.net"
export ATLASSIAN_EMAIL="you@yourcompany.com"
export CONFLUENCE_API_TOKEN="ATATT3x..."
```

| Var | Required | Purpose |
|---|---|---|
| `ATLASSIAN_BASE_URL` | yes | Your site URL. Used to discover `cloudId` and to build user-facing `/wiki/spaces/.../pages/...` links |
| `ATLASSIAN_EMAIL` | yes | Atlassian account email (HTTP Basic username) |
| `CONFLUENCE_API_TOKEN` | yes | The scoped API token from step 1 |
| `ATLASSIAN_CLOUD_ID` | no | Override auto-discovered cloudId. Set to skip the discovery call |

`ATLASSIAN_BASE_URL`, `ATLASSIAN_EMAIL`, and `ATLASSIAN_CLOUD_ID` are **shared
across Atlassian skills** (e.g. `jira-tickets`). The API token is
product-specific — Confluence needs `CONFLUENCE_API_TOKEN`. A JIRA-scoped
token won't work against Confluence endpoints, and vice versa.

### 3. (Optional) Verify

```sh
python3 ~/.claude/skills/confluence-pages/confluence_api.py view 123456
```

On first run the tool fetches your tenant's `cloudId` from
`{ATLASSIAN_BASE_URL}/_edge/tenant_info` and caches it in `.cache.toml` next to
the script.

## How it routes requests

Scoped API tokens **don't work** against the site URL
(`yourcompany.atlassian.net/wiki/api/v2/...`). They must go through the
Atlassian API gateway:

```
https://api.atlassian.com/ex/confluence/{cloudId}/wiki/api/v2/...
```

This is handled automatically — you only need to set `ATLASSIAN_BASE_URL`.

## Troubleshooting

| Symptom | Cause | Fix |
|---|---|---|
| `401 Unauthorized` on every call | Using a legacy (unscoped) token | Create a scoped token with the scopes above |
| `403 Forbidden` on a specific space | Account lacks permission, or token missing a scope | Check space permissions; verify token scopes |
| `409 Conflict` on update | Page changed between fetch and write | Re-run the update so the tool reads the current version |
| `cloudId discovery failed` | `ATLASSIAN_BASE_URL` wrong or site unreachable | Confirm the URL is your `*.atlassian.net` site, not the API gateway |
| Trying to reply to inline comments | The tool only writes footer comments | Use the Confluence UI for inline replies |
