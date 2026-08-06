# Engineer Skills

A multi-agent engineering skills marketplace sharing the same
[Agent Skills](https://agentskills.io) content across Claude, Cursor, and Codex.

## Included skills

- `bitbucket-pull-requests` — create, view, update, comment on, and merge Bitbucket Cloud pull requests.
- `jira-tickets` — read, update, comment on, transition, and search JIRA Cloud tickets.
- `confluence-pages` — read, update, comment on, reply to, and search Confluence Cloud pages.
- `google-docs` — read, search, export, and create/edit Google Docs with the `gws` CLI.
- `jenkins` — list Jenkins jobs, inspect builds and logs, and trigger builds.
- `conventional-commit` — write and validate Conventional Commit messages.
- `tldraw-offline` — operate tldraw Desktop offline canvases.
- `superpowers` — third-party workflow skills from [obra/superpowers](https://github.com/obra/superpowers), included unchanged as a git submodule.

## Layout

```
.claude-plugin/                    # root Claude plugin and marketplace manifests
.cursor-plugin/                    # root Cursor plugin and marketplace manifests
.codex-plugin/                     # root Codex plugin manifest
.agents/plugins/marketplace.json   # Codex marketplace
skills/
  bitbucket-pull-requests/
  jira-tickets/
  confluence-pages/
  google-docs/
  jenkins/
  conventional-commit/
  tldraw-offline/
  superpowers/                     # external plugin repository (submodule)
```

Each authored skill contains its `SKILL.md` and any helpers, tests, or README
directly under `skills/<skill>/`. Only root-level plugin manifests package the
authored skills, using `"skills": "./skills/"`. The Superpowers submodule keeps
its native layout and manifests unchanged.

## Installation

`skills/superpowers` is a git submodule. Clone with
`git clone --recurse-submodules <repo-url>`, or run `git submodule update --init`
after a plain clone.

### Claude Code marketplace

Add the repository by URL or local path, then install either root plugin:

```
/plugin marketplace add <repo-url>
/plugin install engineer-skills@engineer-skills
/plugin install superpowers@engineer-skills
```

### Manual install

Link or copy individual authored skills into an agent's discovery directory:

```
ln -s ~/.config/agentic-engineering/skills/jira-tickets ~/.claude/skills/jira-tickets
ln -s ~/.config/agentic-engineering/skills/jira-tickets ~/.cursor/skills/jira-tickets
ln -s ~/.config/agentic-engineering/skills/jira-tickets ~/.agents/skills/jira-tickets
```

## Development

```sh
bun test
```

`bun test` covers packaging integrity and a sensitive-data allowlist scan.
