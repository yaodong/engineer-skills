---
name: google-docs
description: >-
  Use when the user wants to read, list, search, export, CREATE, or EDIT
  Google Docs in their Google Drive — even if they don't say "Google Docs".
  Read triggers — docs.google.com/document/... and drive.google.com/file/...
  URLs, "the doc / google doc / shared doc / drive file", "find docs I own",
  "what's in my drive", "export this doc to markdown", "save the doc to a
  file", "show recent docs". Write triggers — "create a doc", "make a new
  google doc", "draft a doc", "write/append to the doc", "edit the doc",
  "add a section to the doc", "update the doc title". Backed by the gws
  Google Workspace CLI.
license: MIT
---

# Google Docs (via `gws`)

## Overview

This skill drives Google Docs through the **`gws`** CLI (Google Workspace
CLI) — a maintained external tool that builds its command surface from
Google's Discovery Service. It replaces the old bundled read-only Python
tool and adds **write** capability (create/edit Docs).

Command shape: `gws <service> <resource> <action>` with `--params '{…}'`
(URL/query params) and `--json '{…}'` (request body). Reads run freely;
**every mutation follows the confirm-before-mutate workflow** below.

**Setup (install + auth) lives in `README.md`** in this skill directory, not
here — so it isn't loaded into context on every use. If the preflight below
fails, point the user to `README.md`. **Never auto-install, never auto-auth.**

## When NOT to use

- Google Sheets cell data, Slides content — out of scope for this skill
  (the underlying `gws` can reach them via `gws sheets …` / `gws slides …`,
  but this skill won't guide that).
- Non-Google file types in Drive (PDFs, Office files) — `export` only works
  on Google-native Docs; use `gws drive files download` for raw bytes.
- Confluence pages — use the `confluence-pages` skill.
- Internal company docs not in Google Drive.

## Preflight (run before any operation)

`gws`'s exit codes are lax and its `auth status` output is not pure JSON, so
parse carefully — never trust command success alone.

1. **Binary present?**
   ```sh
   command -v gws
   ```
   Missing → stop, point the user to `README.md` (install). Do not install.

2. **Authenticated? Parse the JSON — strip the preamble, read `auth_method`.**
   ```sh
   gws auth status
   ```
   The output starts with a non-JSON line (e.g. `Using keyring backend:
   keyring`) followed by a JSON block. Slice from the first `{` before
   parsing (do it inside Python so no `sed` is needed):
   ```sh
   gws auth status 2>/dev/null | python3 -c "import json,sys; t=sys.stdin.read(); print(json.loads(t[t.index('{'):])['auth_method'])"
   ```
   `auth status` exits `0` even when unauthenticated — judge by the
   `auth_method` value, not the exit code. If it is `"none"` (or absent) →
   **unauthenticated**: stop, point the user to `README.md` (auth). Do not
   auth for them.

3. **Write scopes — check BEFORE any mutation.** `gws auth status` lists the
   granted scopes in its `scopes` array. Before any
   create/update/batchUpdate/+write/delete, confirm a write-capable scope is
   present (`…/auth/documents` or `…/auth/drive` — the non-`.readonly`
   forms):
   ```sh
   gws auth status 2>/dev/null | python3 -c "import json,sys; t=sys.stdin.read(); s=set(json.loads(t[t.index('{'):]).get('scopes') or []); print('write' if {'https://www.googleapis.com/auth/documents','https://www.googleapis.com/auth/drive'} & s else 'readonly')"
   ```
   If this prints `readonly` (only `.readonly` scopes granted) → **stop**,
   point the user to `README.md` to re-auth with write scopes
   (`gws auth login --services drive,docs` or `--full`). Don't let the write
   fail post-confirmation. As a backstop, if a mutation still returns a
   permission/`insufficient authentication scopes` error, stop and send the
   user to re-auth — do not retry blindly.

## Reading Docs (runs freely after preflight steps 1–2)

### List recent Docs

Reproduce the old tool's behavior exactly — Drive otherwise returns trashed
files and only the user's own corpus:

```sh
gws drive files list --params '{
  "q": "mimeType='\''application/vnd.google-apps.document'\'' and trashed = false",
  "orderBy": "modifiedTime desc",
  "corpora": "allDrives",
  "includeItemsFromAllDrives": true,
  "supportsAllDrives": true,
  "pageSize": 20,
  "fields": "nextPageToken, files(id,name,mimeType,modifiedTime,owners(displayName,emailAddress))"
}'
```

- Restrict to your own: add ` and '\''me'\'' in owners` to `q`.
- Shared-with-you: add ` and sharedWithMe = true` to `q`.
- In a folder: add ` and '\''FOLDER_ID'\'' in parents` to `q`.
- Pagination: pass the returned `nextPageToken` back as `"pageToken"` in
  `--params`, or use `--page-all --page-limit N` to auto-paginate (NDJSON,
  one line per page). Don't silently truncate — surface that more pages exist.

### Search Docs by name or body

```sh
# by name (default, faster, more reliable)
gws drive files list --params '{"q":"name contains '\''TERM'\'' and mimeType='\''application/vnd.google-apps.document'\'' and trashed = false","orderBy":"modifiedTime desc","corpora":"allDrives","includeItemsFromAllDrives":true,"supportsAllDrives":true,"pageSize":20,"fields":"nextPageToken, files(id,name,mimeType,modifiedTime,owners(displayName,emailAddress))"}'

# by body content (slower; Drive only fulltext-indexes after a doc is opened a few times)
gws drive files list --params '{"q":"fullText contains '\''TERM'\'' and mimeType='\''application/vnd.google-apps.document'\'' and trashed = false","orderBy":"modifiedTime desc","corpora":"allDrives","includeItemsFromAllDrives":true,"supportsAllDrives":true,"pageSize":20,"fields":"nextPageToken, files(id,name,mimeType,modifiedTime,owners(displayName,emailAddress))"}'
```

**Escaping rule (REQUIRED).** Before interpolating a user-supplied term into
a `name contains '…'` or `fullText contains '…'` clause, escape it: replace
each backslash `\` with `\\` **first**, then replace each single quote `'`
with `\'`. Order matters. Without this, a term like `Bob's plan` breaks the
query or silently changes it.

### Doc metadata

```sh
gws drive files get --params '{"fileId":"DOC_ID","supportsAllDrives":true,"fields":"id,name,mimeType,modifiedTime,createdTime,owners(displayName,emailAddress),webViewLink,shared,starred"}'
```

### Read a Doc as Markdown

**`export` writes to a FILE, never stdout** (verified on 0.22.5). Without
`-o` it dumps to `download.bin` in the current directory and prints a JSON
status (`{"bytes":…,"mimeType":…,"saved_file":…,"status":"success"}`).
`-o -` does NOT mean stdout — it literally creates a file named `-`. The
`-o` path must resolve **inside the current working directory** — an absolute
path like `/tmp/doc.md` is rejected with a `validationError` ("resolves to …
which is outside the current directory"). So pass a relative output name,
then read that file (the `saved_file` field in the JSON status gives its
absolute path):

```sh
gws drive files export --params '{"fileId":"DOC_ID","mimeType":"text/markdown"}' -o doc-export.md
# then read ./doc-export.md (it contains the Markdown body; the command's own
# stdout is just the JSON status line, not the content)
```

A Doc id is the segment between `/d/` and `/edit` in its URL:
`https://docs.google.com/document/d/<DOC_ID>/edit`.

Export caveats (Google's exporter): anchor `{#…}` markers are noise; embedded
image URLs are short-lived; comments/suggestions are NOT exported. `export`
only works on Google-native Docs — it errors on uploaded PDFs/Office files
(use `gws drive files download` for raw bytes).

## Writing Docs — confirm-before-mutate (REQUIRED workflow)

`--dry-run` validates request **shape only** (it prints the request JSON and
exits 0) — it does NOT check auth, scopes, resource existence, or
permissions. So dry-run is not a safety net. For **every** mutation
(`create`, `update`, `batchUpdate`, `+write`, `delete`):

1. **Auth + write-scope preflight** — run preflight steps 1–3 above,
   including the write-scope check (`scopes` must include `…/auth/documents`
   or `…/auth/drive`). Missing creds or read-only scopes → stop, send to
   `README.md`.
2. **Target read** (for `update`/`batchUpdate`/`delete`) — fetch the target's
   metadata first and show the user *which* doc will change:
   ```sh
   gws drive files get --params '{"fileId":"DOC_ID","supportsAllDrives":true,"fields":"id,name,webViewLink"}'
   ```
   This identifies the target but does NOT guard against concurrent edits
   (see revision note below).
3. **Dry-run** to validate shape (expect `"dry_run": true` JSON, exit 0):
   ```sh
   gws docs documents batchUpdate --dry-run --params '{"documentId":"DOC_ID"}' --json '{ … requests … }'
   ```
4. **Show the user** the previewed request + the target identity from step 2.
5. **Get explicit confirmation.** Wait for a clear yes.
6. **Run for real, then inspect the returned response.** `gws` returns the
   created/updated resource (or `batchUpdate` replies) — read it to confirm
   the change applied. Only do a separate read-back when the response is
   empty/ambiguous or the user asks to verify.

**Destructive ops** (`gws drive files delete`, trashing, permission changes)
get an EXTRA explicit callout before confirmation — name the doc and state
that `delete` is permanent (it bypasses trash).

### Create a Doc (two-step, non-atomic)

`gws docs documents create` makes a **blank** doc — it **ignores any content**
in the request. Content must be added in a second step. If that second step
fails or is denied, you're left with a stranded blank doc.

```sh
# Step A — create the blank doc (returns the new documentId)
gws docs documents create --json '{"title":"My New Doc"}'

# Step B — add content (plain text append)
gws docs +write --document NEW_DOC_ID --text 'First paragraph of content.'
# — or, for structured/rich content, batchUpdate (see below) —
```

Tell the user this is two steps. If Step B fails, **report the id of the
now-blank doc** from Step A so it isn't silently orphaned.

### Edit a Doc

Plain-text append (simplest):
```sh
gws docs +write --document DOC_ID --text 'Appended text.'
```

Structured edits via `batchUpdate` (insert/replace/format at indices):
```sh
gws docs documents batchUpdate --params '{"documentId":"DOC_ID"}' --json '{
  "requests": [
    { "insertText": { "location": { "index": 1 }, "text": "Hello" } }
  ]
}'
```

**Concurrent-edit safety.** A `batchUpdate` built from prior document
content/indices is last-writer-wins if the doc changed between read and
write. For **non-trivial index-based edits**, read `revisionId` immediately
before building the request:
```sh
gws docs documents get --params '{"documentId":"DOC_ID","fields":"revisionId"}'
```
and pass it in `writeControl` so a concurrent edit fails the call instead of
corrupting the doc:
```sh
gws docs documents batchUpdate --params '{"documentId":"DOC_ID"}' --json '{
  "requests": [ … ],
  "writeControl": { "requiredRevisionId": "REVISION_ID_FROM_GET" }
}'
```
For **trivial/append edits** (`+write`, title change), revision locking is
optional — accept last-writer risk. (Verify the exact `writeControl` field
shape against `gws docs documents batchUpdate --help` / the API if a call is
rejected.)

## Gotchas

- `gws` is **pre-v1.0** — command names may shift between versions. If a
  documented command errors as "unknown", re-check with
  `gws <service> <resource> --help`.
- `gws auth status` prints a `Using keyring backend: …` line before its JSON,
  and exits 0 even when unauthenticated — slice from the first `{` and parse
  `auth_method`, never the exit code.
- `gws auth status` lists granted `scopes` — check for `…/auth/documents` or
  `…/auth/drive` (non-`.readonly`) before any write, rather than discovering a
  read-only login only when the write fails.
- Drive `q` defaults to returning trashed files and the user's own corpus —
  the list/search params above override both; keep them.
- `name contains` is more reliable than `fullText contains` (the latter only
  indexes after a doc has been opened/edited a few times).
- `gws drive files export` writes to a file (default `download.bin`), not
  stdout; `-o -` makes a file literally named `-`, and an absolute `-o` path
  outside the working directory is rejected (`validationError`). Give a
  relative `-o` name and read it (or read the `saved_file` path from the JSON
  status). The command's stdout is only a JSON status line.
- Markdown export drops comments/suggestions and uses short-lived image URLs.
