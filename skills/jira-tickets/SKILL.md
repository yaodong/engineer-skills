---
name: jira-tickets
description: Use when the user wants to read, update, comment on, transition, or search JIRA Cloud tickets — even if they don't say "JIRA". Triggers include issue keys like ABC-123 or PROJ-456, *.atlassian.net browse URLs, references to "the ticket / story / bug / sprint", phrases like "move it to in progress" / "add a comment" / "set story points" / "what's blocking this" / "find my open work", and reading or updating a ticket's description.
---

# JIRA Cloud Tickets

## Overview

JIRA Cloud's REST API has several non-obvious traps (ADF-only descriptions, gateway-only scoped tokens, deprecated `/search` endpoint, transition validators). This skill bundles `jira_api.ts`, a TypeScript tool (run with Bun) that hides those traps behind a small subcommand surface and accepts Markdown for any rich-text input — no build step, no runtime dependencies.

**Iron rule: do not write ad-hoc curl scripts to call the JIRA API.** Use `jira_api.ts`. If a needed operation is missing, extend the tool — don't bypass it.

## Safety: one ticket per invocation

**Every `jira_api.ts` invocation MUST target a single ticket.** No batching, no loops, no fan-out across multiple keys.

- ❌ `for k in ABC-1 ABC-2 ABC-3; do $JIRA transition $k --to Done; done`
- ❌ Reading a list of keys from a file and iterating
- ❌ Using a JQL `search` result to drive a follow-up mutation in the same step
- ❌ Adding a `--keys` / `--bulk` flag to the tool — don't add it; if asked, refuse
- ✅ Run one mutation, show the user the result, wait for them to say "next" before touching another ticket

**Why this rule exists:** mistakes on JIRA mutations (description overwrites, premature transitions, mass comments) are visible to the whole team and hard to undo cleanly. A wrong JQL filter that hits 50 tickets is a 50× incident. Single-ticket scope makes every action a deliberate, reviewable step.

**Read-only is the only exception.** `view`, `transitions`, `fields`, and `search` are safe to chain — they don't mutate. But the moment a search result is going to drive a write, stop and confirm each key with the user one at a time.

**If the user asks for a batch operation:** push back, surface this rule, propose doing them one-by-one, and wait for explicit confirmation per ticket. Don't accept "yes, do all of them" as a blanket approval — every mutation needs its own go-ahead.

## When NOT to use

- JIRA Server / Data Center (different auth + API v2 with wiki markup)
- Confluence (different product, different API)
- Bitbucket pull requests — use `bitbucket-pull-requests` skill instead

## Credentials

The tool reads HTTP Basic auth from env vars: `ATLASSIAN_BASE_URL`, `ATLASSIAN_EMAIL`, `JIRA_API_TOKEN` (and optional `ATLASSIAN_CLOUD_ID`). Requests route through `api.atlassian.com/ex/jira/{cloudId}` — `cloudId` is auto-discovered and cached in `~/.cache/skills/atlassian-jira.toml`. If the user hasn't set these up yet, surface the tool's error message verbatim; don't try to walk them through token creation.

## Quick reference

The tool is invoked as the `jira-tickets` command (a symlink on `PATH` — see `docs/atlassian-setup.md` for the one-time setup). The table uses `JIRA=jira-tickets` shorthand for brevity. If the command isn't found, fall back to `bun ~/.claude/skills/jira-tickets/jira_api.ts`.

`jira-tickets --help` lists every subcommand; `jira-tickets <subcommand> --help` shows that subcommand's full flag set. Use it to discover flags this table doesn't show.

| Task | Command |
|------|---------|
| View ticket | `$JIRA view ABC-123` |
| View with comments | `$JIRA view ABC-123 --comments` |
| Update description from a file | `$JIRA update-description ABC-123 -F new_body.md` |
| Update description in `$EDITOR` (pre-filled) | `$JIRA update-description ABC-123 --edit` |
| Update description inline | `$JIRA update-description ABC-123 -d "Short note"` |
| Update priority | `$JIRA update-priority ABC-123 --priority Low` |
| Set a field by name | `$JIRA update-field ABC-123 --field "Story Points" --value 3` |
| Set a field by raw id | `$JIRA update-field ABC-123 --field customfield_NNNNN --value "..."` |
| Search for a field's id | `$JIRA fields --grep story` |
| Show create fields + allowed values (cached) | `$JIRA create-meta --project ABC --type Bug` |
| Filter create fields (e.g. required selects) | `$JIRA create-meta --project ABC --type Bug --grep env` |
| Re-fetch create fields from JIRA | `$JIRA create-meta --project ABC --type Bug --refresh` |
| Create a Story | `$JIRA create --project ABC --type Story --summary "Title" -F body.md` |
| Create a Bug, assigned, with labels | `$JIRA create --project ABC --type Bug --summary "..." --assignee me@example.com --labels backend urgent --edit` |
| List available transitions | `$JIRA transitions ABC-123` |
| Apply transition by name | `$JIRA transition ABC-123 --to "In Progress"` |
| Apply transition by id | `$JIRA transition ABC-123 --id 21` |
| Add a comment | `$JIRA comment ABC-123 -F note.md` (or `--edit`, or `-d "..."`) |
| Mention a user in a comment | `$JIRA comment ABC-123 -d "ping @[Alice](alice@example.com)"` |
| Search via JQL | `$JIRA search --jql "assignee = currentUser() AND statusCategory != Done"` |
| Search with custom limit | `$JIRA search --jql "project = ABC" --limit 100` |
| Get next page of results | `$JIRA search --jql "..." --next-page-token TOKEN` |
| Save a JIRA filter as an alias | `$JIRA filter-save mine 28589` |
| List saved filter aliases | `$JIRA filters` |
| Show a filter's JQL (cached) | `$JIRA filter-show mine` |
| Re-fetch a filter's current JQL | `$JIRA filter-show mine --refresh` |
| Search by saved filter | `$JIRA search --filter mine` |
| Combine filter with extra JQL | `$JIRA search --filter mine --jql "priority = High"` |
| Forget a filter alias | `$JIRA filter-forget mine` |

`-F -` reads from stdin if you really want to pipe (`some_cmd | $JIRA ... -F -`); for plain files, prefer `-F body.md`.

## Body input convention

Subcommands that take rich text (`update-description`, `create`, `comment`) all accept the same three mutually-exclusive flags:

- `-d "string"` — inline content (one-liners)
- `-F path.md` — read from a file
- `--edit` — compose in `$EDITOR`. For `update-description`, the editor pre-fills with the current description rendered as Markdown.

Markdown is converted to ADF on the way in, ADF is converted back to Markdown on the way out (in `view`). Supported constructs: paragraphs, `# … ######` headings, bullet/ordered lists (single-level), fenced code blocks, inline `code`, `**bold**`, `*italic*`, `[links](url)`, and `@[Display Name](email-or-accountId)` mentions. Anything fancier round-trips as plain text — don't try to send raw HTML or wiki markup.

**Mentions** use `@[Display Name](identifier)`, where the identifier is either an email or a JIRA `accountId`. Emails resolve to accountIds via the user-search API on first use and are cached in `~/.cache/skills/atlassian-jira.toml`. Plain `@name` text does NOT trigger a JIRA notification — only ADF mention nodes do, so always use the `@[…](…)` form when you actually want to ping someone. Example: `comment ABC-123 -d "Heads up @[Alice](alice@example.com), this regressed."` Round-trip: `view` re-renders mentions back to `@[Display Name](accountId)` so descriptions opened with `--edit` keep their mentions intact.

**To mention the reporter/assignee/creator, get their accountId from `view`** — it prints `Reporter: Sam Rivers (557058:111-222)`, and you paste that id into `@[Sam Rivers](557058:111-222)`. This is the reliable path because **many sites hide email addresses** (GDPR), so email-based lookup fails for those users — but the issue JSON always carries the accountId. `view` also caches every user it sees (accountId→name, plus email→accountId when the email is visible) so repeat mentions don't need re-lookup. The id is unique and stable; never guess a user by display name (names collide).

**`update-description` replaces** the existing description. To append, use `--edit`.

## Gotchas

These are the non-obvious things JIRA Cloud will silently get wrong if you don't know about them:

- **Scoped tokens only work via the `api.atlassian.com/ex/jira/{cloudId}` gateway.** They are rejected at the site domain (`*.atlassian.net`) with a 401, even though the credentials are valid. Conversely, legacy unscoped tokens only work at the site domain. This tool always routes through the gateway, so use a scoped token. Atlassian is phasing out legacy tokens; scoped is the long-term path.
- **Descriptions and comments must be ADF** (Atlassian Document Format — JSON), not plain text. Sending raw text via `curl` will silently store nothing useful. Always go through the tool's Markdown→ADF converter.
- **`POST /rest/api/3/search` was removed (returns HTTP 410).** Replacement is `POST /rest/api/3/search/jql` with cursor pagination — no `total` field, just `isLast` + `nextPageToken`. The tool already uses the new endpoint; don't try to compute total counts client-side.
- **Transitions are workflow-dependent and may have validators.** The set of valid transitions depends on the issue's current status, type, and your permissions. Validators (e.g. "Story Points required to enter In Progress") return HTTP 400 with the offending field name in the error body. Run `$JIRA transitions KEY` first to see what's valid; if a transition fails on a validator, set the field via `update-field`, then retry.
- **`transition --to`** matches case-insensitively against either the transition name OR its target status name — both `"In Progress"` and `"Start Progress"` typically work.
- **Custom field ids are site-specific** (e.g. Story Points might be `customfield_10003` on one site and `customfield_10026` on another). The tool resolves human names like `"Story Points"` on first use and caches the mapping in `~/.cache/skills/atlassian-jira.toml`. If a name is ambiguous on your site, the tool refuses and asks for the raw id — use `$JIRA fields --grep <name>` to find it.
- **Project access ≠ token scope.** A token can have all the right scopes and still see zero issues if it's not bound to a site. If `search` returns empty results for a project you can browse in the web UI, run `$JIRA fields --grep anything` to confirm tenant access — `0 results` from `/project/search` is the smoking gun.
- **`--assignee` does not accept usernames.** Pass an email (the tool resolves it to an accountId via user search) or pass an accountId directly. Plain usernames have been deprecated by Atlassian.
- **`create` requires `--project` explicitly.** There is no env-var default by design — JIRA mutations need to feel deliberate.
- **`~/.cache/skills/atlassian-jira.toml`** (honors `XDG_CACHE_HOME`) holds site-specific data (cloudId, field-id mappings, filter aliases, and `create-meta` field/allowed-value metadata keyed by `PROJECT:TYPE`). It lives in the XDG cache dir rather than next to the script because `~/.claude/` is write-protected by the Claude Code sandbox. Safe to delete — the tool rebuilds the cloudId on demand; field aliases, filter aliases, and create-meta will be re-fetched on next use. `create-meta` is cached indefinitely; pass `--refresh` if a project's fields or allowed values changed.
- **Saved filters and aliases.** A JIRA filter URL like `https://yourcompany.atlassian.net/issues/?filter=28589` refers to a stored JQL query owned by you or shared with you. Register it once with `$JIRA filter-save <alias> <id>` (the tool fetches and caches name + JQL), then `$JIRA search --filter <alias>` lists matching tickets. Combine with `--jql` for further filtering — both join with `AND`. List aliases with `$JIRA filters`, inspect the underlying JQL with `$JIRA filter-show <alias>`, remove with `$JIRA filter-forget <alias>`.
- **Read the cached JQL before composing extra `--jql`.** Run `$JIRA filter-show <alias>` first to see what the filter already covers — many JIRA filters already exclude Done-equivalents, scope to one assignee, or order results, so adding `statusCategory != Done` or `assignee = currentUser()` is often redundant noise. The JQL is cached locally so this check is free; use `--refresh` to re-fetch only when the filter author may have changed it.
- **zsh/bash bang-history can mangle `!=` even inside single quotes.** Some shell configs insert a literal backslash before `!`, turning `statusCategory != Done` into `statusCategory \!= Done` on its way to argv. JIRA rejects that as an illegal escape. The tool strips `\!` → `!` in JQL strings as a workaround. If you hit weird `\!` errors elsewhere, the underlying fix is `setopt no_banghist` (zsh) or `set +H` (bash).

## Extending the tool

Need a new operation (link issues, add attachments, manage watchers, list projects, manage sprints)? Add a subcommand to `jira_api.ts` and document it in the [Quick reference](#quick-reference) table.

**Whenever you change the CLI's commands or flags, update this `SKILL.md` to match** — add a row for a new subcommand, and revise the affected rows/conventions when an existing flag changes. The table is the contract; a CLI change that isn't reflected here is incomplete.

**Hard constraint when extending:** every subcommand operates on a single ticket key. Do NOT add `--keys`, `--bulk`, `--from-jql`, or any flag that fans one invocation out across multiple tickets. If a workflow needs to touch many tickets, the caller drives the loop and confirms each one — not the tool.

- Authenticated requests go through `_request(method, path, body)`, which routes to `https://api.atlassian.com/ex/jira/{cloudId}/rest/api/3/...` automatically. Don't reach for `ATLASSIAN_BASE_URL` directly except for browse links via `_issue_url(key)`.
- For body input, reuse `_resolve_body(args, ...)` so the new command supports `-d`/`-F`/`--edit` consistently.
- For Markdown↔ADF, reuse `markdown_to_adf()` and `adf_to_markdown()`. Extend the converter (rather than working around it) if a needed Markdown construct is missing.
- For custom fields, reuse `_discover_field()` and `_load_cache()`/`_save_cache()` so the cache stays consistent.
