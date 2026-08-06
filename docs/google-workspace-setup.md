# google-workspace skills — setup

Google Workspace skills backed by the **`gws`** CLI (Google Workspace CLI).
Currently ships one skill — `google-docs` — with more (Sheets, Slides, Gmail)
to follow. All skills in this group share the same `gws` install and OAuth
login, so this one-time setup covers the whole group.

The skills assume `gws` is already installed and authenticated. They will
**never** install or authenticate for you — if a skill's preflight fails, it
sends you here.

## 1. Install `gws`

Pick one:

```sh
brew install googleworkspace-cli         # Homebrew (macOS)
npm install -g @googleworkspace/cli       # npm
cargo install --git https://github.com/googleworkspace/cli --locked   # cargo
```

Or download a pre-built binary from the project's GitHub Releases.

Verify:

```sh
gws --version        # expect: gws 0.22.x or newer
```

## 2. Authenticate — with WRITE scopes

`gws auth setup` configures a GCP project + OAuth client (needs `gcloud`),
then `gws auth login` runs the browser OAuth flow.

```sh
gws auth setup --login          # one shot: configure project, then log in
# — or, if a client is already configured —
gws auth login                  # browser OAuth, interactive scope picker
```

### Scopes matter — do NOT log in read-only

These skills both **read and write**. Log in with write scopes, not the
`.readonly` variants. For `google-docs` that means Docs + Drive write —
`https://www.googleapis.com/auth/documents` and
`https://www.googleapis.com/auth/drive`. A skill checks `gws auth status` for
the scopes it needs before any mutation and will stop and send you back here if
only read scopes are present.

```sh
gws auth login --services drive,docs      # scope picker limited to Drive + Docs (pick write scopes)
# — or grant everything —
gws auth login --full                     # all scopes (incl. cloud-platform)
```

Do **not** use `gws auth login --readonly` for these skills.

## 3. Verify

```sh
gws auth status
```

Output begins with a `Using keyring backend: …` line, then a JSON block.
In the JSON, `"auth_method"` must be something **other than `"none"`**
(e.g. `"oauth2"`). If it still says `"none"`, auth did not complete — re-run
step 2.

## Skills in this group

| Skill | Purpose | Extra scopes |
|-------|---------|--------------|
| `google-docs` | Read, list, search, export, create, and edit Google Docs | Docs + Drive **write** |

## Troubleshooting

| Symptom | Fix |
|---------|-----|
| `gws: command not found` | Install (step 1); ensure the install bin dir is on `PATH`. |
| `auth_method: "none"` after login | Login didn't persist; re-run `gws auth login`. |
| A write fails with a permission/scope error | You're logged in read-only (or without the skill's write scope). Re-run `gws auth login --services drive,docs` (or `--full`). |
| `setup` fails | `gws auth setup` needs `gcloud` installed and a GCP project you can use. |
