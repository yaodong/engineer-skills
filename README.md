# Engineer Skills

A [Claude Code](https://docs.claude.com/en/docs/claude-code) skills marketplace for engineering workflows, organized as plugins.

## Plugins

| Plugin | Description |
|--------|-------------|
| `atlassian` | Atlassian Cloud skills sharing scoped-token auth: `jira-tickets` (read, update, comment, transition, search JIRA tickets), `confluence-pages` (read, update, comment, reply, search wiki pages), and `bitbucket-pull-requests` (create, view, update, comment, merge PRs). |
| `google-docs` | Read, search, export, and create/edit Google Docs via the `gws` Google Workspace CLI. |
| `superpowers` | Third-party skills library by [Jesse Vincent (obra/superpowers)](https://github.com/obra/superpowers), vendored as a git submodule: TDD, debugging, planning, and collaboration workflows. |

## Installation

This repo is a Claude Code plugin marketplace (`.claude-plugin/marketplace.json`).

> **Submodule note:** `superpowers` is a git submodule. Clone with
> `git clone --recurse-submodules <repo-url>` (or run
> `git submodule update --init` after a plain clone) so its skills are present.

### From the marketplace

Add the repo (by URL or local path), then install the plugins you want:

```
/plugin marketplace add <repo-url>        # or ./engineer-skills for a local clone
/plugin install atlassian@engineer-skills
/plugin install google-docs@engineer-skills
/plugin install superpowers@engineer-skills
```

### Manual install

Skip the marketplace and copy a skill's folder directly — Claude Code loads any
`~/.claude/skills/<name>/SKILL.md`:

```
cp -R atlassian/skills/jira-tickets ~/.claude/skills/jira-tickets
```
