# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What this repo is

A Claude Code **plugin marketplace** (`.claude-plugin/marketplace.json`). It's a collection of plugins; each plugin bundles one or more *skills*.

## Layout

```
.claude-plugin/marketplace.json   # lists every plugin (name, description, version, source path)
<plugin>/
  .claude-plugin/plugin.json       # plugin manifest — name/description must match the marketplace entry
  skills/<skill>/                  # one directory per skill
tests/test_plugin_integrity.py     # marketplace + SKILL.md spec guardrails
```

One plugin is a **git submodule** (vendored third-party skills) — don't edit it here. Clone with `--recurse-submodules` (or `git submodule update --init`) or its skills are missing; the integrity tests exclude it.

## Anatomy of a skill

A skill is a directory with a `SKILL.md` plus, where it needs to act on an external system, a self-contained helper tool and its tests.

- **`SKILL.md`** — YAML frontmatter (`name`, `description`, `license`) then a Markdown body.
  - `name`: kebab-case, ≤64 chars, **must equal the directory name**.
  - `description`: load-bearing — it's the trigger text Claude matches to decide when to invoke the skill, so it enumerates concrete phrasings and URL patterns rather than summarizing. ≤1024 chars.
  - Body: ≤500 lines (progressive disclosure). Push install/setup and long reference material into a sibling `README.md` so it isn't loaded into context on every use.
- **Bundled helper tool** (optional): a **stdlib-only** Python script (`urllib`, `argparse`, `tomllib`, …) — no third-party deps — so the skill works the moment its folder is copied to `~/.claude/skills/`. The SKILL.md enforces an **iron rule: never write ad-hoc curl/python to hit the API — use the bundled tool, and extend it if an operation is missing.**
- **Site-specific cache**: tools auto-discover and cache per-site data in a gitignored `.cache.toml` next to the script — safe to delete, the tool rebuilds it.

Recurring conventions in the mutating tools worth preserving when you extend them:
- **Single-resource safety** — one resource per invocation; no batching, loops, or `--bulk`/`--keys` flags (refuse them even if asked). Reads chain freely; a read driving a write is confirmed one resource at a time.
- **Rich-text round-trip** — systems that store rich text as a JSON document format accept Markdown on input and render back to Markdown on output. Extend the converter rather than working around it.

## Commands

```sh
# Run the repo's own tests (excludes the vendored submodule)
python3 -m pytest tests/ <plugin>/ -q

# Single file / single test
python3 -m pytest path/to/test_*.py -q
python3 -m pytest path/to/test_*.py::ClassName::test_name
```

`tests/test_plugin_integrity.py` is the guardrail: every plugin `source` must have a matching `.claude-plugin/plugin.json` (name + description identical to the marketplace entry), and every `SKILL.md` frontmatter is validated against the [agentskills.io spec](https://agentskills.io/specification). It also asserts specific README phrasing in places. PyYAML is required for the spec-compliance tests (they skip if absent).

## Editing notes

- Changing a plugin's `name`/`description` means updating **both** the marketplace entry and the plugin's `plugin.json`, or integrity tests fail.
- Keep new bundled tools dependency-free (stdlib only).
- Don't edit the submodule plugin.
