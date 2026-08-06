---
name: confluence-pages
description: Use when the user wants to read, update, comment on, reply to, or search Confluence Cloud wiki pages — even if they don't say "Confluence". Triggers include `*.atlassian.net/wiki/...` URLs, references to "the page / wiki / runbook / doc", phrases like "update the wiki" / "add a comment" / "find pages I wrote" / "save this page to a file", and reading or rewriting a page's body.
---

# Confluence Cloud Pages

## Overview

Confluence Cloud's REST API has several non-obvious traps (storage-format-only bodies, optimistic version locking on every update, gateway-only scoped tokens, two separate endpoints for footer vs. inline comments). This skill bundles `confluence_api.ts`, a TypeScript tool (run with Bun) that hides those traps behind a small subcommand surface and accepts Markdown for any rich-text input — no build step, no runtime dependencies.

**Iron rule: do not write ad-hoc curl scripts to call the Confluence API.** Use `confluence_api.ts`. If a needed operation is missing, extend the tool — don't bypass it.

## Safety: one page per invocation

**Every `confluence_api.ts` invocation MUST target a single page (or a single comment).** No batching, no loops, no fan-out across multiple page ids.

- ❌ `for id in 12345 12346 12347; do $CONF update $id -F new.md; done`
- ❌ Reading a list of page ids from a file and iterating
- ❌ Using a CQL `search` result to drive a follow-up `update` in the same step
- ❌ Adding a `--ids` / `--bulk` flag to the tool — don't add it; if asked, refuse
- ✅ Run one mutation, show the user the result, wait for them to say "next" before touching another page

**Why this rule exists:** wiki page mutations (body overwrites, retitles, mass comments) are visible to the whole team and hard to undo cleanly — Confluence keeps version history but reverting requires manual UI clicks. A wrong CQL filter that hits 50 pages is a 50× incident. Single-page scope makes every action a deliberate, reviewable step.

**Read-only is the only exception.** `view`, `save`, `comments`, and `search` are safe to chain — they don't mutate. But the moment a search result is going to drive a write, stop and confirm each page id with the user one at a time.

**If the user asks for a batch operation:** push back, surface this rule, propose doing them one-by-one, and wait for explicit confirmation per page. Don't accept "yes, do all of them" as a blanket approval — every mutation needs its own go-ahead.

## When NOT to use

- Confluence Server / Data Center (different auth + different API surface)
- JIRA tickets — use `jira-tickets` skill instead
- Bitbucket pull requests — use `bitbucket-pull-requests` skill instead
- File / image attachments on pages (this tool only handles page body and comments)

## Credentials

The tool reads HTTP Basic auth from env vars: `ATLASSIAN_BASE_URL`, `ATLASSIAN_EMAIL`, `CONFLUENCE_API_TOKEN` (and optional `ATLASSIAN_CLOUD_ID`). Requests route through `api.atlassian.com/ex/confluence/{cloudId}` — `cloudId` is auto-discovered and cached in `~/.cache/skills/atlassian-confluence.toml`. If the user hasn't set these up yet, surface the tool's error message verbatim; don't try to walk them through token creation.

## Quick reference

The tool is invoked as the `confluence-pages` command (a symlink on `PATH` — see `docs/atlassian-setup.md` for the one-time setup). The table uses `CONF=confluence-pages` shorthand for brevity. If the command isn't found, fall back to `bun ~/.claude/skills/confluence-pages/confluence_api.ts`.

`confluence-pages --help` lists every subcommand; `confluence-pages <subcommand> --help` shows that subcommand's full flag set. Use it to discover flags this table doesn't show.

| Task | Command |
|------|---------|
| View page (renders body to Markdown) | `$CONF view 123456` |
| Save page body to a file | `$CONF save 123456 -o page.md` |
| Save page body to stdout | `$CONF save 123456 -o -` |
| Update page body from a file | `$CONF update 123456 -F new_body.md` |
| Update page body in `$EDITOR` (pre-filled) | `$CONF update 123456 --edit` |
| Update page body and retitle | `$CONF update 123456 --title "New Title" -F body.md` |
| Update with a version note | `$CONF update 123456 --message "fix typo" -F body.md` |
| List footer comments | `$CONF comments 123456` |
| List footer + inline comments | `$CONF comments 123456 --inline` |
| Add a top-level footer comment | `$CONF comment 123456 -F note.md` |
| Reply to a comment | `$CONF reply 998877 -d "Thanks for the heads-up."` |
| Find pages you created | `$CONF search --mine` |
| CQL search | `$CONF search --cql "space = ENG AND type = page AND title ~ \"oncall\""` |
| CQL + restrict to your pages | `$CONF search --cql "space = ENG" --mine` |

`-F -` reads from stdin if you really want to pipe (`some_cmd | $CONF ... -F -`); for plain files, prefer `-F body.md`.

**Page ids:** the easiest way to get one is the URL — `https://yourcompany.atlassian.net/wiki/spaces/ENG/pages/123456/Title-Slug` → id is `123456`.

## Body input convention

Subcommands that take rich text (`update`, `comment`, `reply`) all accept the same three mutually-exclusive flags:

- `-d "string"` — inline content (one-liners)
- `-F path.md` — read from a file
- `--edit` — compose in `$EDITOR`. For `update`, the editor pre-fills with the current page body rendered as Markdown.

Markdown is converted to Confluence storage format on the way in, storage is converted back to Markdown on the way out (in `view` and `save`). Supported constructs: paragraphs, `# … ######` headings, bullet/ordered lists (single-level), fenced code blocks (rendered as Confluence code macros), inline `code`, `**bold**`, `*italic*`, `[links](url)`, and pipe tables (header row + `|---|---|` separator + body rows, one row per line). Anything fancier round-trips as plain text — don't try to send raw HTML or wiki markup.

**Pipe tables must be on their own lines** — each row on its own line, with a real `|---|` separator row below the header. A collapsed single-line table (`| A | B ||---|---||1|2|`) is not recognized and will be stored as literal text. Cell content may contain inline formatting (bold/italic/code/links), but not block-level constructs (lists, code fences, nested tables).

**`update` replaces** the entire page body. To append, use `--edit` (the editor pre-fills with the current rendered Markdown).

## Gotchas

These are the non-obvious things Confluence Cloud will silently get wrong if you don't know about them:

- **Scoped tokens only work via the `api.atlassian.com/ex/confluence/{cloudId}` gateway.** They are rejected at the site domain (`*.atlassian.net/wiki/...`) with a 401, even though the credentials are valid. Conversely, legacy unscoped tokens only work at the site domain. This tool always routes through the gateway, so use a scoped token.
- **Page bodies are not plain text or Markdown.** They're stored as Confluence "storage format" (XHTML-ish, with `<ac:structured-macro>` tags for code blocks etc.). Sending raw text or Markdown via `curl` will silently store something broken. Always go through the tool's Markdown→storage converter.
- **Updates require version bumping.** Every `PUT /pages/{id}` must include `version.number = current + 1`. The tool reads the current version before every update and increments it automatically — but if two people edit the same page concurrently, you get a 409 Conflict and have to re-fetch + retry. The error message will say so explicitly.
- **Two endpoints for comments.** Footer comments (the discussion at the bottom of a page) and inline comments (anchored to highlighted text) are separate APIs. The tool reads both via `comments --inline` but **only writes footer comments** — inline comments require a `selection` and a text anchor, which is not a useful API for an assistant. If a user wants to reply to an inline comment, do it in the UI.
- **CQL is not JQL.** Confluence search uses CQL. Common forms: `creator = currentUser()`, `type = page`, `space = ENG`, `title ~ "oncall"` (note `~` for fuzzy match, `=` for exact). The `--mine` flag is shorthand for `type = page AND creator = currentUser()`.
- **Search results are content stubs, not full pages.** The output of `search` shows ids, types, space keys, and titles. To read a page body, follow up with `view <id>` or `save <id>`.
- **The webui URL is relative.** When the API returns `_links.webui = "/spaces/ENG/pages/123/Title"`, the actual page lives at `{ATLASSIAN_BASE_URL}/wiki{webui}` (note the `/wiki` prefix). The tool already does this for the `URL:` line.

## Common mistakes

| Mistake | Fix |
|---------|-----|
| Sending raw Markdown directly to a page body via curl | Won't work — Confluence stores XHTML-like storage format. Use this tool. |
| Using a JIRA-scoped token for Confluence (or vice versa) | Tokens are product-specific. Create a separate token with Confluence scopes. |
| `409 Conflict` on update | Page changed between your fetch and your write. Re-run the update; the tool re-reads the version automatically. |
| Forgetting that `update` replaces the whole body | Use `--edit` to append — it pre-fills with current content. |
| Looking up a page by title with a script | Use `$CONF search --cql 'title = "Exact Title" AND space = SPACEKEY'` instead of building a custom title-lookup. |
| Trying to reply to an inline comment | Tool only handles footer comments. For inline replies, use the UI. |

## Extending the tool

Need a new operation (page labels, child-page listing, attachments, copy/move pages, page restrictions)? Add a subcommand to `confluence_api.ts` and document it in the table above.

**Whenever you change the CLI's commands or flags, update this `SKILL.md` to match** — add a row for a new subcommand, and revise the affected rows/conventions when an existing flag changes. The table is the contract; a CLI change that isn't reflected here is incomplete.

**Hard constraint when extending:** every subcommand operates on a single page id (or a single comment id). Do NOT add `--ids`, `--bulk`, `--from-cql`, or any flag that fans one invocation out across multiple pages. If a workflow needs to touch many pages, the caller drives the loop and confirms each one — not the tool.

- API base path: `https://api.atlassian.com/ex/confluence/{cloudId}/wiki/api/v2/...` (v2) for pages and comments. Use v1 (`/wiki/rest/api/...`) only when v2 has no equivalent — currently that's `search` (CQL) and a handful of admin endpoints.
- Auth is already wired up; reuse `_request(method, path, body)`.
- For body input, reuse `_resolve_body(args, ...)` so the new command supports `-d`/`-F`/`--edit` consistently.
- For Markdown↔storage, reuse `markdown_to_storage()` and `storage_to_markdown()`. Extend the converter (rather than working around it) if a needed Markdown construct is missing.
- For updates, always GET the current page first to read `version.number` and `status` — never construct a write request without those.
