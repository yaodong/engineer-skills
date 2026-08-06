---
name: bitbucket-pull-requests
description: Use when creating, viewing, listing, updating, commenting on, or merging pull requests on Bitbucket Cloud (bitbucket.org remotes).
---

# Bitbucket Cloud Pull Requests

## Overview

Bitbucket Cloud has no official CLI (`acli` covers Jira and Rovo Dev only, not Bitbucket). This skill provides a TypeScript tool (run with Bun) that wraps the Bitbucket Cloud REST API — no build step, no runtime dependencies.

**Iron rule: do not write ad-hoc curl scripts to call the Bitbucket API.** Use `bitbucket_api.ts`. If a needed operation is missing, extend the tool — don't bypass it.

## When to use

- "Create a PR for this branch"
- "Update the PR title or description"
- "Add a comment to PR #123"
- "Merge PR #123"
- "What's in PR #123?"
- "List my open PRs on this repo"
- Any Bitbucket Cloud PR operation from CLI

**Don't use for:** GitHub (use `gh`), Bitbucket Data Center / Server (different API), Bitbucket Pipelines management.

## Credentials

The tool reads HTTP Basic auth from env vars: `ATLASSIAN_EMAIL` and `BITBUCKET_API_TOKEN` (`email:token`). Workspace + repo slug are auto-parsed from `git remote get-url origin` — no base URL or cloudId needed (Bitbucket Cloud uses the fixed `api.bitbucket.org` host). If the user hasn't set the env vars up yet, surface the tool's error message verbatim; don't try to walk them through token creation. Full setup lives in `docs/atlassian-setup.md`.

## Quick reference

Run from inside a git checkout of the target repo. Always invoke the tool as `bun ~/.claude/skills/bitbucket-pull-requests/bitbucket_api.ts` — do not rely on a `PATH` command. The table below uses `BB=bun ~/.claude/skills/bitbucket-pull-requests/bitbucket_api.ts` as shorthand for brevity.

`$BB --help` lists every subcommand; `$BB <subcommand> --help` shows that subcommand's full flag set. Use it to discover flags this table doesn't show.

| Task | Command |
|------|---------|
| Create PR (current branch → default branch) from a file | `$BB create -t "TITLE" -F body.md` |
| Create PR with explicit branches | `$BB create -t "TITLE" -s feature/x -D master -F body.md` |
| Create PR composing in `$EDITOR` | `$BB create -t "TITLE" --edit` |
| Create PR in draft status | `$BB create -t "TITLE" -F body.md --draft` |
| Update description from a file | `$BB update-description 123 -F new_body.md` |
| Update description in `$EDITOR` (pre-filled) | `$BB update-description 123 --edit` |
| Update title | `$BB update-title 123 -t "New title"` |
| Mark a draft PR ready for review | `$BB ready 123` |
| Add a comment | `$BB comment 123 -F note.md` (or `--edit`, or `-d "..."`) |
| Add an inline comment on a file line | `$BB comment 123 --path src/foo.java --to 42 -F note.md` |
| Merge a PR | `$BB merge 123 --strategy squash --close-source-branch` |
| View a PR | `$BB view 123` |
| View a repository commit | `$BB commit <hash> --json` |
| Read a PR's comment thread | `$BB comments 123 --json` |
| List open PRs (default limit 25) | `$BB list` |
| Latest 10 PRs for a repo (any state) | `$BB --repo-url https://bitbucket.org/WS/REPO list --state ALL --limit 10` |
| List open PRs for current branch | `$BB list --branch $(git branch --show-current)` |
| List PRs I authored | `$BB list --author me` |
| List PRs I author OR review | `$BB list --author me --reviewer me --match any` |
| List PRs for agent parsing | `$BB list --author me --json` |
| List with custom state/limit | `$BB list --state MERGED --limit 100` |

`-F -` reads from stdin if you really want to pipe (`some_cmd | $BB ... -F -`); for plain files, prefer `-F body.md`.

### Targeting a repo without a checkout

`--workspace`/`--repo` (or `--repo-url`) are **top-level** flags — they go *before* the subcommand. `--repo-url` accepts any Bitbucket URL form (SSH remote, HTTPS remote, or a browser URL like `https://bitbucket.org/WS/REPO/pull-requests/123`) and sets workspace + repo from it. Inside a checkout with a `bitbucket.org` origin, all three are optional; passing only `--workspace` or only `--repo` overrides that one value and fills the other from `origin`.

## Conventions

- **Body input options (`create`, `update-description`, `comment`):** `-d "string"` for one-liners, `-F file.md` for prepared content, `--edit` to compose in `$EDITOR`. They are mutually exclusive.
- **`--edit` pre-populates** with current content for `update-description` and `update-title`. For `create`, the editor opens with a comment header listing source/dest branches and the commits being included; lines starting with `#` at the top are stripped on save.
- **`update-description` and `update-title` replace** the existing value entirely. To append to a description, use `--edit`.
- **Inline comments:** add `--path <repo-relative-file>` to anchor a `comment` to a file. Add `--to N` for a line in the NEW file (an added or context line) or `--from N` for a line in the OLD file (a removed or context line); omit both to comment on the file as a whole. `--to`/`--from` require `--path`. The path and line must fall on the PR's diff or Bitbucket rejects the anchor.
- **Reviewers:** `--reviewer` accepts a UUID (preferred, wrapped in `{braces}`), a cached display name (e.g. `--reviewer "Harish Gujja"`), or a username. UUID is most reliable — Bitbucket has been deprecating username-based lookups.
- **Reviewer cache:** `view` and `create` auto-populate `~/.cache/skills/bitbucket-cloud.toml` (honors `XDG_CACHE_HOME`) with the display-name → UUID of every reviewer/participant they see. This is a cross-repo cache — once a person has appeared on any PR you viewed, `--reviewer "Their Name"` resolves to their UUID on the next `create`. To seed a name you haven't seen yet, `view` a PR they're on. Safe to delete; it rebuilds on next `view`.
- **`list` identity filters:** `--author` and `--reviewer` each accept `me` (resolves to the authenticated user), a UUID, or a username. With both set, `--match all` (default) requires both; `--match any` matches either (OR). Results are deduped by PR id (an OR query can otherwise return one row per matching reviewer).
- **`list` sorting & state:** `--sort` defaults to `-updated_on` (most recently updated first); `-created_on` lists newest-created. `--state ALL` lists every state instead of just `OPEN`.
- **Output:** mutating commands print `{"id": N, "url": "..."}` on success — surface the URL to the user. `list --json` prints structured PR summaries with `values` and `has_more`; prefer it when another tool or agent will consume the output. `commit --json` returns Bitbucket's raw commit object, including `hash` and `date`.
- **`list` pagination:** default `--limit 25`. Text output prints a stderr hint when more results are available; JSON output sets `has_more: true`.

## Common mistakes

| Mistake | Fix |
|---------|-----|
| Using `gh` on a Bitbucket repo | `gh` is GitHub-only. Use this tool. |
| Writing a one-off `curl` to hit the API | Forbidden by this skill. Add a subcommand to `bitbucket_api.ts` if needed. |
| Passing description inline with newlines | Use `-F file.md` or `--edit`. |
| Forgetting `--workspace`/`--repo` outside a git checkout | Either `cd` into the repo or pass both flags explicitly. |
| Parsing tabular `list` output in scripts | Use `list --json` instead. |
| Token with wrong scope → 403 | Token needs `Pull requests: write` on that specific repo. The tool's 403 message says this. |

## Extending the tool

Need a new operation (decline PR, approve/unapprove, request changes, manage reviewers post-create, fetch diff)? Add a subcommand to `bitbucket_api.ts` and document it in the table above. The Bitbucket REST API base is `https://api.bitbucket.org/2.0/repositories/{workspace}/{repo}/...`. Auth is already wired up; reuse `_request(method, path, body)`. For body input, reuse `_resolve_body(args, ...)` so the new command supports `-d`/`-F`/`--edit` consistently.

**Whenever you change the CLI's commands or flags, update this `SKILL.md` to match** — add a row for a new subcommand, and revise the affected rows/conventions when an existing flag changes. The table is the contract; a CLI change that isn't reflected here is incomplete.
