# CLAUDE.md

This file provides guidance to coding agents working with this repository.

## What this repo is

A multi-agent plugin marketplace. One root `engineer-skills` plugin exposes all
authored skills to Claude, Cursor, and Codex. The separate `superpowers` plugin
is vendored unchanged as a git submodule.

## Layout

```
.claude-plugin/plugin.json         # root umbrella plugin
.claude-plugin/marketplace.json    # Claude marketplace
.cursor-plugin/plugin.json
.cursor-plugin/marketplace.json    # Cursor marketplace
.codex-plugin/plugin.json
.agents/plugins/marketplace.json   # Codex marketplace
skills/<skill>/SKILL.md            # authored skills are flat under skills/
skills/superpowers/                # external plugin repository (git submodule)
  skills/<skill>/SKILL.md
tests/plugin_integrity.test.ts    # packaging and skill guardrails
```

Do not edit `skills/superpowers` here. Clone with `--recurse-submodules` or run
`git submodule update --init` after cloning.

This repo depends only on Bun and TypeScript for authored code and tests.

## Anatomy of a skill

A skill directory contains `SKILL.md` and, when needed, a self-contained helper,
tests, and a sibling README.

- `SKILL.md` frontmatter contains `name`, `description`, and `license`.
- `name` is kebab-case, at most 64 characters, and matches the directory name.
- `description` contains concrete trigger phrases and URL patterns and is at most 1024 characters.
- Keep the body within 500 lines; move setup and reference material to a sibling README or `docs/`.
- Bundled TypeScript helpers run with Bun and have no runtime package dependencies.
- Mutating tools operate on one resource per invocation; reads may chain freely.
- Preserve rich-text Markdown round-tripping by extending existing converters.

## Commands

```sh
bun test
```

`bun test` runs packaging guardrails under `tests/` plus skill helper suites under
`skills/*/tests/`. The integrity tests verify root-only manifests, the two
marketplace entries, the flat authored layout, and Agent Skills specification
compliance.

They also run a sensitive-data scan before anything is published. It is built
from allowlists, not denylists — a denylist of real employer or client names
would have to spell those names out in a committed file, which is the leak it
claims to prevent. So it flags absolute home paths, secret-shaped tokens, and
any email domain or Atlassian site not on a short placeholder allowlist, and it
derives the machine's username at runtime instead of hardcoding it. To also ban
project-specific words, list them one per line in `sensitive-terms.local`
(gitignored) or pass `SENSITIVE_TERMS` as a comma-separated environment
variable.

## Installation

```
/plugin install engineer-skills@engineer-skills
/plugin install superpowers@engineer-skills
ln -s ~/.config/agentic-engineering/skills/jira-tickets ~/.claude/skills/jira-tickets
```

## Editing notes

- Keep authored skills at `skills/<skill>/SKILL.md` with no per-skill plugin manifests.
- Keep all three root plugin manifests equivalent and set `"skills": "./skills/"`.
- Marketplaces list only `engineer-skills` and `superpowers`.
- Keep bundled tools dependency-free beyond Bun's built-in APIs.
- Do not edit the Superpowers submodule.
