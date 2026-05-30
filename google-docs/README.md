# google-docs skill — one-time setup

This skill drives Google Docs through the **`gws`** CLI (Google Workspace
CLI). The skill assumes `gws` is already installed and authenticated. It will
**never** install or authenticate for you — if its preflight fails, it sends
you here.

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

This skill both **reads and writes** Docs. Log in with Docs + Drive **write**
scopes — `https://www.googleapis.com/auth/documents` and
`https://www.googleapis.com/auth/drive` (NOT the `.readonly` variants). The
skill checks `gws auth status` for these before any mutation and will stop and
send you back here if only read scopes are present.

```sh
gws auth login --services drive,docs      # scope picker limited to Drive + Docs (pick write scopes)
# — or grant everything —
gws auth login --full                     # all scopes (incl. cloud-platform)
```

Do **not** use `gws auth login --readonly` for this skill.

## 3. Verify

```sh
gws auth status
```

Output begins with a `Using keyring backend: …` line, then a JSON block.
In the JSON, `"auth_method"` must be something **other than `"none"`**
(e.g. `"oauth2"`). If it still says `"none"`, auth did not complete — re-run
step 2.

## Troubleshooting

| Symptom | Fix |
|---------|-----|
| `gws: command not found` | Install (step 1); ensure the install bin dir is on `PATH`. |
| `auth_method: "none"` after login | Login didn't persist; re-run `gws auth login`. |
| A write fails with a permission/scope error | You're logged in read-only (or without Docs/Drive write scope). Re-run `gws auth login --services drive,docs` (or `--full`). |
| `setup` fails | `gws auth setup` needs `gcloud` installed and a GCP project you can use. |
