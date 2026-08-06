---
name: jenkins
description: >-
  Use when the user wants to control a Jenkins CI server — list jobs (including
  jobs nested in folders), check build status/history, trigger a build, or read
  console logs. Triggers include "Jenkins", a JENKINS_BASE_URL host, job paths
  like team-a/service/deploy, "kick off a build", "is the build green", "show me
  the console output / failure log", "what jobs do we have".
compatibility: >-
  Requires Bun (runs .ts files directly). Needs a Jenkins server reachable via
  JENKINS_BASE_URL and a user-scoped API token in JENKINS_USER /
  JENKINS_API_TOKEN (HTTP Basic auth).
---

# Jenkins Control

## Overview

This skill bundles `jenkins_api.ts`, a dependency-free TypeScript tool (run
under Bun) for controlling a Jenkins server: list jobs (recursing folders),
check build status, trigger builds, and fetch console logs.

**Iron rule: do not write ad-hoc curl/shell scripts to call the Jenkins API.**
Use `jenkins_api.ts`. It centralizes auth, CSRF crumb handling, folder
recursion, and the trigger safety guardrails. If a needed operation is missing,
extend the tool — don't bypass it.

## Safety: one trigger per invocation

**`trigger` mutates shared CI and may deploy.** Treat it like the most dangerous
command here.

- The tool triggers exactly ONE job per invocation. It has no `--bulk`, `--all`,
  or loop flag — don't add one; if asked, refuse.
- **Confirm with the user before every `trigger`.** State the job and any
  parameters, get explicit go-ahead, then run it. Don't batch confirmations.
- If asked to trigger several jobs, push back: surface this rule, propose running
  them one at a time, and get a separate go-ahead per job. "Yes, all of them" is
  not blanket approval.

`list`, `status`, and `log` are read-only and safe to chain.

## Credentials

Reads HTTP Basic auth from env vars: `JENKINS_BASE_URL`, `JENKINS_USER`,
`JENKINS_API_TOKEN`. Jenkins tokens are user-scoped, so the username is
required. If they're unset, surface the tool's error verbatim; don't walk the
user through token creation (the README covers that).

## Quick reference

The commands below use the `jenkins` command, a symlink on `PATH` (see the
`README.md` for the one-time setup). If it isn't found, fall back to
`bun ~/.claude/skills/jenkins/jenkins_api.ts <args>` directly.

`jenkins --help` lists every subcommand; `jenkins <subcommand> --help` shows
that subcommand's full flag set. Use it to discover flags this table doesn't
show.

| Task | Command |
|------|---------|
| List all jobs (cached) | `jenkins list` |
| Refresh the job list | `jenkins list --refresh` |
| Recent build history | `jenkins status team-a/service/deploy` |
| Build history, last 25 | `jenkins status team-a/service/deploy -n 25` |
| Trigger a build (confirm first!) | `jenkins trigger team-a/service/deploy` |
| Trigger + wait for build number | `jenkins trigger team-a/service/deploy --wait` |
| Trigger with parameters | `jenkins trigger team-a/service/deploy -p BRANCH=main -p DEPLOY=true` |
| Console log (last completed) | `jenkins log team-a/service/deploy` |
| Console log for a build | `jenkins log team-a/service/deploy --build 42` |
| Tail the log | `jenkins log team-a/service/deploy --tail 50` |

## How it works

- **Job paths are folder-aware.** A job nested in folders is addressed by its
  full slash path, e.g. `team-a/service/deploy`. `list` recurses every folder
  and prints these full paths.
- **The cache** lives at `~/.cache/skills/jenkins.toml` and holds one server's
  jobs (keyed by `base_url`). `status`, `trigger`, and `log` resolve the job
  path against this cache; if a job isn't found, run `list --refresh`. If you
  point `JENKINS_BASE_URL` at a different server, the cache is treated as stale
  until you `list --refresh`.

## Gotchas

- **`trigger` is async.** It queues a build and prints the queue item URL; the
  build number isn't known at trigger time. Pass `--wait` to poll the queue
  (bounded) until the number is assigned, or use `status <job>` to watch
  progress.
- **`log` defaults to `lastCompletedBuild`**, not `lastBuild` — `lastBuild` may
  point at a still-running build with partial output. Use `--build N` for a
  specific build.
- **`--tail` is client-side.** Jenkins `consoleText` has no server-side tail, so
  the tool fetches the full log and keeps the last N lines.
- **CSRF crumb** is fetched automatically for `trigger` and sent under the header
  name Jenkins reports (`crumbRequestField`); if the crumb issuer is disabled,
  the trigger proceeds without it.
- **Job not in cache** → run `list --refresh`. New or renamed jobs won't resolve
  until the cache is rebuilt.

## Extending the tool

Need a new operation (abort a build, list parameters, queue inspection)? Add a
subcommand to `jenkins_api.ts`. Keep the single-job safety model: do NOT add any
flag that fans one `trigger` invocation across multiple jobs.

**Whenever you change the CLI's commands or flags, update this `SKILL.md` to
match** — add a row to the Quick reference table for a new subcommand, and
revise the affected rows/conventions when an existing flag changes. The table
is the contract; a CLI change that isn't reflected here is incomplete.
