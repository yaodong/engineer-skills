#!/usr/bin/env bun
// JIRA Cloud REST API helper for ticket operations.
//
// Auth: env vars (HTTP Basic). Site/email are shared across Atlassian products:
//   - ATLASSIAN_BASE_URL  (e.g. https://yourcompany.atlassian.net)
//   - ATLASSIAN_EMAIL
//   - JIRA_API_TOKEN      (product-specific scoped token)
//   - ATLASSIAN_CLOUD_ID  (optional, auto-discovered)
//
// JIRA Cloud descriptions/comments are stored as ADF (Atlassian Document Format).
// This tool accepts Markdown on input and renders ADF back to Markdown on output.

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { spawnSync } from "node:child_process";

const DEFAULT_SEARCH_LIMIT = 25;

function _resolve_cache_path(): string {
  // Cache lives in ~/.cache/skills/, not next to the script.
  // ~/.claude/ is write-protected by the Claude Code sandbox, so a cache file
  // beside the script cannot be written. The XDG cache dir is outside that
  // protected tree and persists across sessions.
  const base = process.env.XDG_CACHE_HOME || path.join(os.homedir(), ".cache");
  const dir = path.join(base, "skills");
  fs.mkdirSync(dir, { recursive: true });
  return path.join(dir, "atlassian-jira.toml");
}

// Exported (mutable) so tests can override to a tmp path.
export let CACHE_PATH: string = _resolve_cache_path();

export function _set_cache_path(p: string): void {
  CACHE_PATH = p;
}

export class JiraError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "JiraError";
  }
}

// Test seam: tests override `deps._request` and `deps._site_url`.
export const deps: {
  _request: (method: string, p: string, body?: any) => Promise<any>;
  _site_url: () => string;
} = {
  _request: (m, p, body) => _request_impl(m, p, body),
  _site_url: () => _site_url_impl(),
};

// ---------- auth & http ----------

function _site_url_impl(): string {
  const url = process.env.ATLASSIAN_BASE_URL;
  if (!url) {
    throw new JiraError("Set ATLASSIAN_BASE_URL (e.g. https://yourcompany.atlassian.net).");
  }
  return url.replace(/\/+$/, "");
}

export function _site_url(): string {
  return deps._site_url();
}

async function _discover_cloud_id(site: string): Promise<string> {
  let resp: Response;
  try {
    resp = await fetch(site + "/_edge/tenant_info", { headers: { Accept: "application/json" } });
  } catch (e: any) {
    throw new JiraError(
      `cloudId discovery failed at ${site}/_edge/tenant_info -> network error: ${e?.message ?? e}. ` +
        `Verify ATLASSIAN_BASE_URL points to your *.atlassian.net site.`
    );
  }
  if (!resp.ok) {
    throw new JiraError(
      `cloudId discovery failed at ${site}/_edge/tenant_info -> HTTP ${resp.status}. ` +
        `Verify ATLASSIAN_BASE_URL points to your *.atlassian.net site.`
    );
  }
  const data = await resp.json();
  const cloud_id = data.cloudId;
  if (!cloud_id) throw new JiraError(`tenant_info did not return a cloudId: ${JSON.stringify(data)}`);
  return cloud_id;
}

async function _get_cloud_id(): Promise<string> {
  const override = process.env.ATLASSIAN_CLOUD_ID;
  if (override) return override;
  const site = _site_url();
  const cache = _load_cache();
  const tenant = cache.tenant;
  if (tenant.site === site && tenant.cloud_id) return tenant.cloud_id;
  const cloud_id = await _discover_cloud_id(site);
  tenant.site = site;
  tenant.cloud_id = cloud_id;
  _save_cache(cache);
  return cloud_id;
}

async function _api_base(): Promise<string> {
  return `https://api.atlassian.com/ex/jira/${await _get_cloud_id()}`;
}

function _auth_header(): string {
  const email = process.env.ATLASSIAN_EMAIL;
  const token = process.env.JIRA_API_TOKEN;
  if (!email || !token) {
    throw new JiraError(
      "Set ATLASSIAN_EMAIL and JIRA_API_TOKEN. Create a token at " +
        "https://id.atlassian.com/manage-profile/security/api-tokens"
    );
  }
  return "Basic " + Buffer.from(`${email}:${token}`).toString("base64");
}

function _explain_http_error(method: string, url: string, code: number, detail: string): string {
  if (code === 401) {
    return (
      `${method} ${url} -> 401 Unauthorized. ` +
      "Check ATLASSIAN_EMAIL and JIRA_API_TOKEN. If using a legacy (unscoped) token, " +
      "switch to a scoped token — this tool routes through the api.atlassian.com " +
      "gateway, which only accepts scoped tokens.\n" +
      detail
    );
  }
  if (code === 403) {
    return (
      `${method} ${url} -> 403 Forbidden. ` +
      "Token lacks permission on this project, or scoped token missing required scope.\n" +
      detail
    );
  }
  if (code === 404) {
    return (
      `${method} ${url} -> 404 Not Found. ` +
      "Issue/project doesn't exist, or token can't see it.\n" +
      detail
    );
  }
  return `${method} ${url} -> HTTP ${code}\n${detail}`;
}

async function _request_impl(method: string, p: string, body: any = null): Promise<any> {
  const url = p.startsWith("http") ? p : `${await _api_base()}${p}`;
  const headers: Record<string, string> = {
    Authorization: _auth_header(),
    Accept: "application/json",
  };
  const init: RequestInit = { method, headers };
  if (body !== null && body !== undefined) {
    headers["Content-Type"] = "application/json";
    init.body = JSON.stringify(body);
  }
  let resp: Response;
  try {
    resp = await fetch(url, init);
  } catch (e: any) {
    throw new JiraError(`${method} ${url} -> network error: ${e?.message ?? e}`);
  }
  const text = await resp.text();
  if (!resp.ok) throw new JiraError(_explain_http_error(method, url, resp.status, text));
  return text ? JSON.parse(text) : {};
}

export async function _request(method: string, p: string, body: any = null): Promise<any> {
  return deps._request(method, p, body);
}

// ---------- markdown <-> ADF ----------

const _INLINE_PATTERN =
  /(`[^`]+`)|(\*\*[^*]+\*\*)|(\*[^*]+\*)|(@\[[^\]]+\]\([^)]+\))|(\[[^\]]+\]\([^)]+\))/g;

export function _md_inline_to_adf(
  text: string,
  resolve_mention: ((id: string) => string) | null = null
): any[] {
  const nodes: any[] = [];
  let pos = 0;
  let m: RegExpExecArray | null;
  _INLINE_PATTERN.lastIndex = 0;
  while ((m = _INLINE_PATTERN.exec(text)) !== null) {
    if (m.index > pos) nodes.push({ type: "text", text: text.slice(pos, m.index) });
    const token = m[0];
    if (token.startsWith("`")) {
      nodes.push({ type: "text", text: token.slice(1, -1), marks: [{ type: "code" }] });
    } else if (token.startsWith("**")) {
      nodes.push({ type: "text", text: token.slice(2, -2), marks: [{ type: "strong" }] });
    } else if (token.startsWith("*")) {
      nodes.push({ type: "text", text: token.slice(1, -1), marks: [{ type: "em" }] });
    } else if (token.startsWith("@[")) {
      const mm = token.match(/@\[([^\]]+)\]\(([^)]+)\)/);
      if (mm) {
        const display = mm[1];
        const ident = mm[2];
        const account_id = resolve_mention ? resolve_mention(ident) : ident;
        nodes.push({ type: "mention", attrs: { id: account_id, text: `@${display}` } });
      }
    } else if (token.startsWith("[")) {
      const lm = token.match(/\[([^\]]+)\]\(([^)]+)\)/);
      if (lm) {
        nodes.push({
          type: "text",
          text: lm[1],
          marks: [{ type: "link", attrs: { href: lm[2] } }],
        });
      }
    }
    pos = m.index + token.length;
  }
  if (pos < text.length) nodes.push({ type: "text", text: text.slice(pos) });
  if (nodes.length > 0) return nodes;
  return text ? [{ type: "text", text }] : [];
}

function _starts_block(stripped: string): boolean {
  return (
    stripped.startsWith("#") ||
    stripped.startsWith("```") ||
    /^[-*]\s+/.test(stripped) ||
    /^\d+\.\s+/.test(stripped)
  );
}

export function markdown_to_adf(
  md: string,
  resolve_mention: ((id: string) => string) | null = null
): any {
  const lines = md.split("\n");
  const content: any[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    const stripped = line.trim();

    if (!stripped) {
      i++;
      continue;
    }

    if (stripped.startsWith("```")) {
      const lang = stripped.slice(3).trim() || null;
      const codeLines: string[] = [];
      i++;
      while (i < lines.length && !lines[i].trim().startsWith("```")) {
        codeLines.push(lines[i]);
        i++;
      }
      i++;
      const block: any = {
        type: "codeBlock",
        content: codeLines.length ? [{ type: "text", text: codeLines.join("\n") }] : [],
      };
      if (lang) block.attrs = { language: lang };
      content.push(block);
      continue;
    }

    const hm = stripped.match(/^(#{1,6})\s+(.*)$/);
    if (hm) {
      const level = hm[1].length;
      content.push({
        type: "heading",
        attrs: { level },
        content: _md_inline_to_adf(hm[2], resolve_mention),
      });
      i++;
      continue;
    }

    if (/^[-*]\s+/.test(stripped)) {
      const items: any[] = [];
      while (i < lines.length && /^[-*]\s+/.test(lines[i].trim())) {
        const item_text = lines[i].trim().replace(/^[-*]\s+/, "");
        items.push({
          type: "listItem",
          content: [{ type: "paragraph", content: _md_inline_to_adf(item_text, resolve_mention) }],
        });
        i++;
      }
      content.push({ type: "bulletList", content: items });
      continue;
    }

    if (/^\d+\.\s+/.test(stripped)) {
      const items: any[] = [];
      while (i < lines.length && /^\d+\.\s+/.test(lines[i].trim())) {
        const item_text = lines[i].trim().replace(/^\d+\.\s+/, "");
        items.push({
          type: "listItem",
          content: [{ type: "paragraph", content: _md_inline_to_adf(item_text, resolve_mention) }],
        });
        i++;
      }
      content.push({ type: "orderedList", content: items });
      continue;
    }

    const para_lines: string[] = [line];
    i++;
    while (i < lines.length && lines[i].trim() && !_starts_block(lines[i].trim())) {
      para_lines.push(lines[i]);
      i++;
    }
    const para_text = para_lines.map((l) => l.trim()).join(" ");
    content.push({ type: "paragraph", content: _md_inline_to_adf(para_text, resolve_mention) });
  }
  return { type: "doc", version: 1, content };
}

function _adf_inline_to_md(nodes: any[]): string {
  const out: string[] = [];
  for (const n of nodes) {
    const t = n.type;
    if (t === "text") {
      let text = n.text || "";
      for (const mark of n.marks || []) {
        const mt = mark.type;
        if (mt === "code") text = `\`${text}\``;
        else if (mt === "strong") text = `**${text}**`;
        else if (mt === "em") text = `*${text}*`;
        else if (mt === "link") {
          const href = mark.attrs?.href || "";
          text = `[${text}](${href})`;
        }
      }
      out.push(text);
    } else if (t === "hardBreak") {
      out.push("\n");
    } else if (t === "mention") {
      const attrs = n.attrs || {};
      const account_id = attrs.id || "";
      let display = attrs.text || "@user";
      display = display.replace(/^@+/, "") || "user";
      out.push(`@[${display}](${account_id})`);
    } else {
      if (n.content) out.push(_adf_inline_to_md(n.content));
    }
  }
  return out.join("");
}

export function adf_to_markdown(adf: any): string {
  if (!adf || typeof adf !== "object") return "";
  const content = adf.content || [];
  const blocks: string[] = [];
  for (const node of content) {
    const t = node.type;
    const children = node.content || [];
    if (t === "paragraph") {
      blocks.push(_adf_inline_to_md(children));
    } else if (t === "heading") {
      const level = node.attrs?.level || 1;
      blocks.push("#".repeat(level) + " " + _adf_inline_to_md(children));
    } else if (t === "bulletList") {
      const lines: string[] = [];
      for (const item of children) {
        const inner = adf_to_markdown({ content: item.content || [] });
        lines.push("- " + inner.replace(/\n/g, "\n  "));
      }
      blocks.push(lines.join("\n"));
    } else if (t === "orderedList") {
      const lines: string[] = [];
      children.forEach((item: any, idx: number) => {
        const inner = adf_to_markdown({ content: item.content || [] });
        lines.push(`${idx + 1}. ` + inner.replace(/\n/g, "\n   "));
      });
      blocks.push(lines.join("\n"));
    } else if (t === "codeBlock") {
      const lang = node.attrs?.language || "";
      const code = children.map((c: any) => c.text || "").join("");
      blocks.push(`\`\`\`${lang}\n${code}\n\`\`\``);
    } else if (t === "rule") {
      blocks.push("---");
    } else if (t === "blockquote") {
      const inner = adf_to_markdown({ content: children });
      blocks.push(inner.split("\n").map((l) => "> " + l).join("\n"));
    } else {
      blocks.push(_adf_inline_to_md(children));
    }
  }
  return blocks.filter((b) => b).join("\n\n");
}

// ---------- body input plumbing ----------

interface BodyArgs {
  data?: string | null;
  file?: string | null;
  edit?: boolean;
}

export function _resolve_body(args: BodyArgs, prefill: string = ""): string {
  const chosen = [
    args.data !== null && args.data !== undefined,
    args.file !== null && args.file !== undefined,
    !!args.edit,
  ].filter(Boolean);
  if (chosen.length > 1) throw new JiraError("Use only one of -d / -F / --edit.");
  if (args.data !== null && args.data !== undefined) return args.data;
  if (args.file !== null && args.file !== undefined) {
    if (args.file === "-") return fs.readFileSync(0, "utf8");
    return fs.readFileSync(args.file, "utf8");
  }
  if (args.edit) return _edit_in_editor(prefill);
  throw new JiraError("Provide one of -d / -F / --edit.");
}

export function _edit_in_editor(prefill: string): string {
  const editor = process.env.EDITOR || "vi";
  const tmpPath = path.join(os.tmpdir(), `jira-edit-${process.pid}-${Date.now()}.md`);
  fs.writeFileSync(tmpPath, prefill);
  try {
    const res = spawnSync(editor, [tmpPath], { stdio: "inherit" });
    if (res.status !== 0) throw new JiraError(`Editor exited with status ${res.status}`);
    const content = fs.readFileSync(tmpPath, "utf8");
    return content.trim() + "\n";
  } finally {
    try {
      fs.unlinkSync(tmpPath);
    } catch {}
  }
}

// ---------- formatting helpers ----------

function _print_json(obj: any): void {
  console.log(JSON.stringify(obj, null, 2));
}

function _issue_url(key: string): string {
  return `${_site_url()}/browse/${key}`;
}

function _summary_line(issue: any): string {
  const f = issue.fields || {};
  return `${issue.key}  [${f.status?.name || "?"}]  ${f.summary || ""}`;
}

// ---------- cache ----------

export const CACHE_TABLES = [
  "tenant",
  "field_ids",
  "field_types",
  "filter_aliases",
  "filter_names",
  "filter_jql",
  "account_ids",
  "user_names",
  "create_meta",
] as const;

type CacheTable = Record<string, string>;
type Cache = Record<string, CacheTable>;

/** Parse a minimal TOML subset: `[section]` headers and `"key" = "value"` pairs. */
function _parse_toml(text: string): Cache {
  const result: Cache = {};
  let current: CacheTable | null = null;
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const section = line.match(/^\[([^\]]+)\]$/);
    if (section) {
      const name = section[1].trim();
      result[name] = result[name] || {};
      current = result[name];
      continue;
    }
    // Both sides are JSON-escaped strings (`json.dumps` in Python), so parse via JSON.
    const eq = line.indexOf("=");
    if (eq < 0 || current === null) continue;
    const rawKey = line.slice(0, eq).trim();
    const rawVal = line.slice(eq + 1).trim();
    let key: string;
    let val: string;
    try {
      key = rawKey.startsWith('"') ? JSON.parse(rawKey) : rawKey;
      val = rawVal.startsWith('"') ? JSON.parse(rawVal) : rawVal;
    } catch {
      continue;
    }
    current[key] = val;
  }
  return result;
}

export function _load_cache(): Cache {
  if (!fs.existsSync(CACHE_PATH)) {
    const empty: Cache = {};
    for (const t of CACHE_TABLES) empty[t] = {};
    return empty;
  }
  const data = _parse_toml(fs.readFileSync(CACHE_PATH, "utf8"));
  for (const t of CACHE_TABLES) {
    if (!(t in data)) data[t] = {};
  }
  return data;
}

export function _save_cache(cache: Cache): void {
  const lines: string[] = ["# Auto-generated by jira_api.ts. Site-specific cache; do not commit.\n"];
  for (const table of CACHE_TABLES) {
    const tbl = cache[table];
    if (!tbl || Object.keys(tbl).length === 0) continue;
    lines.push(`\n[${table}]\n`);
    for (const k of Object.keys(tbl).sort()) {
      lines.push(`${JSON.stringify(k)} = ${JSON.stringify(tbl[k])}\n`);
    }
  }
  fs.writeFileSync(CACHE_PATH, lines.join(""));
}

function _normalize_alias(s: string): string {
  return s.trim().toLowerCase().replace(/[\s_]+/g, "-");
}

async function _discover_field(alias_or_id: string, cache: Cache): Promise<[string, string | undefined]> {
  const field_ids = cache.field_ids;
  const field_types = cache.field_types;

  if (alias_or_id.startsWith("customfield_") || alias_or_id === "priority") {
    return [alias_or_id, field_types[alias_or_id]];
  }

  const norm = _normalize_alias(alias_or_id);
  if (norm in field_ids) {
    const fid = field_ids[norm];
    return [fid, field_types[fid]];
  }

  const fields = await _request("GET", "/rest/api/3/field");
  if (!Array.isArray(fields)) throw new JiraError("Unexpected response from /rest/api/3/field");
  const matches = fields.filter((f: any) => _normalize_alias(f.name || "") === norm);
  if (!matches.length) {
    throw new JiraError(
      `No field matches alias '${alias_or_id}'. ` +
        `Run \`bun jira_api.ts fields --grep ${alias_or_id}\` to search, ` +
        `or pass the raw customfield_NNNNN id.`
    );
  }
  if (matches.length > 1) {
    const ids = matches.map((f: any) => `${f.id} (${f.name})`).join(", ");
    throw new JiraError(
      `Alias '${alias_or_id}' is ambiguous on this site. Candidates: ${ids}. ` +
        `Pass the raw customfield_NNNNN id.`
    );
  }
  const f = matches[0];
  const fid = f.id || "";
  const ftype = f.schema?.type;
  field_ids[norm] = fid;
  if (ftype) field_types[fid] = ftype;
  _save_cache(cache);
  return [fid, ftype];
}

function _looks_like_account_id(s: string): boolean {
  return !s.includes("@");
}

export function _cache_user(cache: Cache, user: any): void {
  if (!user || typeof user !== "object") return;
  const account_id = user.accountId;
  if (!account_id) return;
  const name = user.displayName;
  if (name) cache.user_names[account_id] = name;
  const email = user.emailAddress;
  if (email) cache.account_ids[email] = account_id;
}

export async function _resolve_account_id(identifier: string): Promise<string> {
  if (_looks_like_account_id(identifier)) return identifier;

  const cache = _load_cache();
  const cached = cache.account_ids[identifier];
  if (cached) return cached;

  const users = await _request(
    "GET",
    "/rest/api/3/user/search?query=" + encodeURIComponent(identifier)
  );
  if (!Array.isArray(users) || users.length === 0) {
    throw new JiraError(
      `No JIRA user found for '${identifier}'. Check the email, or pass the accountId directly.`
    );
  }
  if (users.length > 1) {
    const candidates = users
      .map((u: any) => `${u.displayName || "?"} (${u.accountId || "?"})`)
      .join(", ");
    throw new JiraError(
      `Multiple users match '${identifier}': ${candidates}. Pass the accountId directly to disambiguate.`
    );
  }
  const account_id = users[0].accountId;
  if (!account_id) {
    throw new JiraError(
      `User search for '${identifier}' returned no accountId: ${JSON.stringify(users[0])}`
    );
  }
  _cache_user(cache, users[0]);
  cache.account_ids[identifier] = account_id;
  _save_cache(cache);
  return account_id;
}

function _coerce_field_value(field_type: string | undefined, raw: string): any {
  if (field_type === "number") {
    const v = Number(raw);
    if (!Number.isFinite(v)) throw new JiraError(`field requires a number, got '${raw}'`);
    return Number.isInteger(v) ? v : v;
  }
  if (field_type === "option") return { value: raw };
  return raw;
}

// ---------- subcommand handlers ----------

function _format_user(user: any, empty: string = "?"): string {
  if (!user || typeof user !== "object" || !user.accountId) return empty;
  const name = user.displayName || "?";
  return `${name} (${user.accountId})`;
}

export async function cmd_view(args: any): Promise<void> {
  const issue = await _request("GET", `/rest/api/3/issue/${args.key}`);
  const f = issue.fields || {};

  const cache = _load_cache();
  const users_seen: any[] = [f.assignee, f.reporter, f.creator];
  for (const c of f.comment?.comments || []) users_seen.push(c.author);
  for (const u of users_seen) _cache_user(cache, u);
  _save_cache(cache);

  console.log(`Key:       ${issue.key}`);
  console.log(`URL:       ${_issue_url(issue.key || "")}`);
  console.log(`Summary:   ${f.summary || ""}`);
  console.log(`Type:      ${f.issuetype?.name || "?"}`);
  console.log(`Status:    ${f.status?.name || "?"}`);
  console.log(`Assignee:  ${_format_user(f.assignee, "Unassigned")}`);
  console.log(`Reporter:  ${_format_user(f.reporter)}`);
  console.log(`Priority:  ${f.priority?.name || "?"}`);
  console.log();
  console.log("Description:");
  console.log("-".repeat(60));
  console.log(adf_to_markdown(f.description) || "(empty)");
  if (args.comments) {
    console.log();
    console.log("Comments:");
    console.log("-".repeat(60));
    for (const c of f.comment?.comments || []) {
      const author = c.author?.displayName || "?";
      const created = c.created || "";
      console.log(`\n[${author} @ ${created}]`);
      console.log(adf_to_markdown(c.body));
    }
  }
}

async function cmd_update_description(args: any): Promise<void> {
  let prefill = "";
  if (args.edit) {
    const existing = await _request("GET", `/rest/api/3/issue/${args.key}?fields=description`);
    prefill = adf_to_markdown(existing.fields?.description);
  }
  const md = _resolve_body(args, prefill);
  const resolver = await _mention_resolver_for(md);
  const adf = markdown_to_adf(md, resolver);
  await _request("PUT", `/rest/api/3/issue/${args.key}`, { fields: { description: adf } });
  _print_json({ key: args.key, url: _issue_url(args.key) });
}

// Pre-resolve every mention identifier in `md` to an accountId, then return
// a synchronous resolver that reads from that map. `markdown_to_adf` is
// synchronous, so we can't call the async `_resolve_account_id` from inside it.
async function _mention_resolver_for(md: string): Promise<(id: string) => string> {
  const idents = new Set<string>();
  const re = /@\[[^\]]+\]\(([^)]+)\)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(md)) !== null) idents.add(m[1]);
  const resolved: Record<string, string> = {};
  for (const ident of idents) {
    resolved[ident] = await _resolve_account_id(ident);
  }
  return (id: string) => resolved[id] ?? id;
}

async function cmd_update_field(args: any): Promise<void> {
  const cache = _load_cache();
  const [field_id, field_type] = await _discover_field(args.field, cache);
  const value = _coerce_field_value(field_type, args.value);
  await _request("PUT", `/rest/api/3/issue/${args.key}`, { fields: { [field_id]: value } });
  _print_json({ key: args.key, field: field_id, value, url: _issue_url(args.key) });
}

async function cmd_fields(args: any): Promise<void> {
  const fields = await _request("GET", "/rest/api/3/field");
  if (!Array.isArray(fields)) throw new JiraError("Unexpected response from /rest/api/3/field");
  const needle = (args.grep || "").toLowerCase();
  const rows = fields.filter(
    (f: any) =>
      !needle ||
      (f.name || "").toLowerCase().includes(needle) ||
      (f.id || "").toLowerCase().includes(needle)
  );
  for (const f of rows) {
    const ftype = f.schema?.type || "?";
    console.log(`  ${(f.id || "").padEnd(25)} ${String(ftype).padEnd(10)} ${f.name}`);
  }
  if (!rows.length) console.log(`(no fields match '${args.grep}')`);
}

async function _fetch_create_meta_fields(project: string, issue_type: string): Promise<any[]> {
  const types = await _request("GET", `/rest/api/3/issue/createmeta/${project}/issuetypes`);
  const values = types && typeof types === "object" ? types.issueTypes : null;
  if (!values) throw new JiraError(`No issue types returned for project '${project}'`);
  const match = values.find((t: any) => (t.name || "").toLowerCase() === issue_type.toLowerCase());
  if (!match) {
    const names = values.map((t: any) => t.name || "?").join(", ");
    throw new JiraError(`Issue type '${issue_type}' not found. Available: ${names}`);
  }
  const type_id = match.id;
  const meta = await _request(
    "GET",
    `/rest/api/3/issue/createmeta/${project}/issuetypes/${type_id}`
  );
  const fields = meta && typeof meta === "object" ? meta.fields : null;
  if (!fields) throw new JiraError("No fields returned from createmeta");
  const trimmed: any[] = [];
  for (const f of fields) {
    const allowed: any[] = [];
    for (const av of f.allowedValues || []) {
      const label = av.value || av.name || av.label || av.key || "";
      allowed.push({ label, id: av.id });
    }
    trimmed.push({
      fieldId: f.fieldId || "",
      name: f.name || "",
      required: !!f.required,
      allowedValues: allowed,
    });
  }
  return trimmed;
}

async function cmd_create_meta(args: any): Promise<void> {
  const cache = _load_cache();
  const key = `${args.project.toUpperCase()}:${args.type.toLowerCase()}`;
  const cached = cache.create_meta[key];
  let fields: any[];
  let source: string;
  if (cached && !args.refresh) {
    fields = JSON.parse(cached);
    source = "cache";
  } else {
    fields = await _fetch_create_meta_fields(args.project, args.type);
    cache.create_meta[key] = JSON.stringify(fields);
    _save_cache(cache);
    source = "jira";
  }
  const needle = (args.grep || "").toLowerCase();
  for (const f of fields) {
    const name = f.name || "";
    const fid = f.fieldId || "";
    if (needle && !name.toLowerCase().includes(needle) && !fid.toLowerCase().includes(needle))
      continue;
    const req = f.required ? "required" : "optional";
    console.log(`  ${fid.padEnd(25)} ${req.padEnd(9)} ${name}`);
    for (const av of f.allowedValues || []) {
      console.log(`      - ${av.label}  (id=${av.id})`);
    }
  }
  console.log(`\n(source: ${source}; --refresh to re-fetch)`);
}

async function cmd_update_priority(args: any): Promise<void> {
  await _request("PUT", `/rest/api/3/issue/${args.key}`, {
    fields: { priority: { name: args.priority } },
  });
  _print_json({ key: args.key, priority: args.priority, url: _issue_url(args.key) });
}

async function cmd_create(args: any): Promise<void> {
  let md = "";
  if (args.data !== null || args.file !== null || args.edit) md = _resolve_body(args);
  const fields: any = {
    project: { key: args.project },
    summary: args.summary,
    issuetype: { name: args.type },
  };
  if (md.trim()) {
    const resolver = await _mention_resolver_for(md);
    fields.description = markdown_to_adf(md, resolver);
  }
  if (args.assignee) fields.assignee = { accountId: await _resolve_account_id(args.assignee) };
  if (args.priority) fields.priority = { name: args.priority };
  if (args.labels && args.labels.length) fields.labels = args.labels;
  if (args.components && args.components.length)
    fields.components = args.components.map((c: string) => ({ name: c }));
  if (args.field && args.field.length) {
    const cache = _load_cache();
    for (const raw of args.field) {
      if (!raw.includes("=")) throw new JiraError(`--field expects NAME=VALUE, got: '${raw}'`);
      const eq = raw.indexOf("=");
      const name = raw.slice(0, eq);
      const value = raw.slice(eq + 1);
      const [field_id, field_type] = await _discover_field(name, cache);
      fields[field_id] = _coerce_field_value(field_type, value);
    }
  }
  const resp = await _request("POST", "/rest/api/3/issue", { fields });
  const key = resp.key || "";
  _print_json({ key, url: _issue_url(key) });
}

async function cmd_link(args: any): Promise<void> {
  const body = {
    type: { name: args.type },
    inwardIssue: { key: args.key },
    outwardIssue: { key: args.to },
  };
  await _request("POST", "/rest/api/3/issueLink", body);
  _print_json({ linked: `${args.key} ${args.type} ${args.to}`, url: _issue_url(args.key) });
}

async function cmd_transitions(args: any): Promise<void> {
  const resp = await _request("GET", `/rest/api/3/issue/${args.key}/transitions`);
  const rows = (resp.transitions || []).map((t: any) => ({
    id: t.id,
    name: t.name,
    to: t.to?.name,
  }));
  for (const r of rows) {
    console.log(`  ${String(r.id).padStart(4)}  ${(r.name || "").padEnd(25)}  → ${r.to}`);
  }
  if (!rows.length) console.log("(no transitions available — check workflow permissions)");
}

async function cmd_transition(args: any): Promise<void> {
  const resp = await _request("GET", `/rest/api/3/issue/${args.key}/transitions`);
  const transitions = resp.transitions || [];
  let target: any = null;
  if (args.id) {
    target = transitions.find((t: any) => t.id === args.id) || null;
  } else if (args.to) {
    const needle = args.to.toLowerCase();
    target =
      transitions.find(
        (t: any) =>
          (t.name || "").toLowerCase() === needle || (t.to?.name || "").toLowerCase() === needle
      ) || null;
  }
  if (!target) {
    const avail = transitions
      .map((t: any) => `${t.name} → ${t.to?.name}`)
      .join(", ");
    throw new JiraError(`No matching transition for ${args.key}. Available: ${avail || "(none)"}`);
  }
  await _request("POST", `/rest/api/3/issue/${args.key}/transitions`, {
    transition: { id: target.id },
  });
  _print_json({ key: args.key, transitioned_to: target.to?.name, url: _issue_url(args.key) });
}

async function cmd_comment(args: any): Promise<void> {
  const md = _resolve_body(args);
  const resolver = await _mention_resolver_for(md);
  const adf = markdown_to_adf(md, resolver);
  const resp = await _request("POST", `/rest/api/3/issue/${args.key}/comment`, { body: adf });
  _print_json({ id: resp.id, issue: args.key, url: _issue_url(args.key) });
}

function _resolve_filter(alias_or_id: string, cache: Cache): string {
  if (/^\d+$/.test(alias_or_id)) return alias_or_id;
  const aliases = cache.filter_aliases || {};
  const norm = _normalize_alias(alias_or_id);
  if (!(norm in aliases)) {
    const known = Object.keys(aliases).sort().join(", ") || "(none)";
    throw new JiraError(
      `Unknown filter alias '${alias_or_id}'. Known aliases: ${known}. ` +
        `Save with: jira-tickets filter-save <alias> <id>`
    );
  }
  return aliases[norm];
}

function _clean_jql(jql: string): string {
  return jql.replace(/\\!/g, "!");
}

async function cmd_search(args: any): Promise<void> {
  if (!args.jql && !args.filter) throw new JiraError("Provide --jql, --filter, or both.");

  const jql_parts: string[] = [];
  if (args.filter) {
    const cache = _load_cache();
    const filter_id = _resolve_filter(args.filter, cache);
    jql_parts.push(`filter = ${filter_id}`);
  }
  if (args.jql) jql_parts.push(_clean_jql(args.jql));
  const jql = jql_parts.join(" AND ");

  const body: any = {
    jql,
    fields: ["summary", "status", "assignee", "issuetype"],
    maxResults: args.limit,
  };
  if (args.next_page_token) body.nextPageToken = args.next_page_token;
  const resp = await _request("POST", "/rest/api/3/search/jql", body);
  const issues = resp.issues || [];
  for (const i of issues) console.log(_summary_line(i));
  if (resp.isLast === false) {
    const token = resp.nextPageToken || "";
    process.stderr.write(`\n(more results — re-run with --next-page-token ${token})\n`);
  }
}

async function _fetch_filter(filter_id: string): Promise<any> {
  const info = await _request("GET", `/rest/api/3/filter/${filter_id}`);
  if (!info || typeof info !== "object" || !("id" in info)) {
    throw new JiraError(`Filter ${filter_id} not found or not visible to this token.`);
  }
  return info;
}

function _store_filter(cache: Cache, info: any): void {
  const fid = String(info.id);
  cache.filter_names[fid] = info.name || "";
  cache.filter_jql[fid] = info.jql || "";
}

async function cmd_filter_save(args: any): Promise<void> {
  if (!/^\d+$/.test(args.id)) throw new JiraError(`Filter id must be numeric, got '${args.id}'.`);
  const info = await _fetch_filter(args.id);
  const cache = _load_cache();
  const norm = _normalize_alias(args.alias);
  cache.filter_aliases[norm] = args.id;
  _store_filter(cache, info);
  _save_cache(cache);
  _print_json({
    alias: norm,
    filter_id: args.id,
    filter_name: info.name || "",
    owner: info.owner?.displayName || "?",
    jql: info.jql || "",
  });
}

async function cmd_filters(_args: any): Promise<void> {
  const cache = _load_cache();
  const aliases = cache.filter_aliases || {};
  const names = cache.filter_names || {};
  if (!Object.keys(aliases).length) {
    console.log("(no saved filters — use `filter-save <alias> <id>`)");
    return;
  }
  for (const alias of Object.keys(aliases).sort()) {
    const fid = aliases[alias];
    const name = names[fid] || "";
    console.log(`  ${alias.padEnd(20)} ${fid.padStart(8)}  ${name}`);
  }
}

async function cmd_filter_show(args: any): Promise<void> {
  const cache = _load_cache();
  let fid: string;
  if (/^\d+$/.test(args.target)) fid = args.target;
  else fid = _resolve_filter(args.target, cache);

  let name: string;
  let jql: string;
  let owner: string;
  let source: string;
  if (args.refresh || !(fid in (cache.filter_jql || {}))) {
    const info = await _fetch_filter(fid);
    _store_filter(cache, info);
    _save_cache(cache);
    name = info.name || "";
    jql = info.jql || "";
    owner = info.owner?.displayName || "?";
    source = "fresh";
  } else {
    name = cache.filter_names[fid] || "";
    jql = cache.filter_jql[fid] || "";
    owner = "(cached — use --refresh for current owner)";
    source = "cached";
  }
  console.log(`Filter:  ${fid}  (${source})`);
  console.log(`Name:    ${name}`);
  console.log(`Owner:   ${owner}`);
  console.log("JQL:");
  const lines = (jql || "(empty)").split("\n");
  for (const line of lines.length ? lines : ["(empty)"]) console.log(`  ${line}`);
}

async function cmd_filter_forget(args: any): Promise<void> {
  const cache = _load_cache();
  const norm = _normalize_alias(args.alias);
  const aliases = cache.filter_aliases || {};
  if (!(norm in aliases)) throw new JiraError(`No alias named '${args.alias}'.`);
  const fid = aliases[norm];
  delete aliases[norm];
  if (!Object.values(aliases).includes(fid)) {
    delete (cache.filter_names || {})[fid];
    delete (cache.filter_jql || {})[fid];
  }
  _save_cache(cache);
  _print_json({ removed: norm, was_filter_id: fid });
}

// ---------- CLI parsing ----------

const HELP = `usage: jira_api.ts SUBCOMMAND ...

JIRA Cloud helper.

Subcommands:
  view                 Show issue details
  update-description   Replace description (Markdown → ADF)
  update-priority      Set issue priority
  update-field         Set a single simple field (number/string)
  fields               List or search fields on this site
  create-meta          Show createmeta fields for a project/issue-type
  create               Create a new issue
  link                 Link two issues (e.g. Relates, Blocks)
  transitions          List available transitions for an issue
  transition           Apply a transition
  comment              Add a comment
  search               Search by JQL and/or saved filter
  filter-save          Register an alias for a JIRA saved filter
  filters              List saved filter aliases
  filter-show          Print a filter's name + JQL (cached)
  filter-forget        Remove a saved alias

Run '<subcommand> --help' for details on each subcommand.
`;

function _err(msg: string): never {
  process.stderr.write(msg + "\n");
  process.exit(2);
}

function _die_help(_sub: string, text: string): never {
  process.stdout.write(text);
  process.exit(0);
}

function addBodyArgs(argv: string[], i: number, args: any): number | null {
  const a = argv[i];
  if (a === "-d" || a === "--data") {
    args.data = argv[++i];
    return i + 1;
  }
  if (a === "-F" || a === "--file") {
    args.file = argv[++i];
    return i + 1;
  }
  if (a === "--edit") {
    args.edit = true;
    return i + 1;
  }
  return null;
}

function parseArgs(argv: string[]): any {
  const args: any = { cmd: null };
  let i = 0;
  while (i < argv.length && argv[i].startsWith("-")) {
    const a = argv[i];
    if (a === "-h" || a === "--help") _die_help("", HELP);
    _err(`unrecognized top-level argument: ${a}`);
  }
  if (i >= argv.length) _err("error: subcommand is required");
  args.cmd = argv[i++];
  const rest = argv.slice(i);
  switch (args.cmd) {
    case "view": {
      args.key = null;
      args.comments = false;
      for (let j = 0; j < rest.length; j++) {
        const a = rest[j];
        if (a === "-h" || a === "--help") _die_help("view", "usage: view KEY [--comments]\n");
        if (a === "--comments") { args.comments = true; continue; }
        if (a.startsWith("-")) _err(`unrecognized argument: ${a}`);
        if (args.key === null) { args.key = a; continue; }
        _err(`unexpected positional argument: ${a}`);
      }
      if (!args.key) _err("error: key is required");
      args.func = cmd_view;
      break;
    }
    case "update-description": {
      args.key = null;
      args.data = null;
      args.file = null;
      args.edit = false;
      for (let j = 0; j < rest.length; j++) {
        const a = rest[j];
        if (a === "-h" || a === "--help") _die_help("update-description", "usage: update-description KEY (-d TEXT | -F FILE | --edit)\n");
        const nx = addBodyArgs(rest, j, args);
        if (nx !== null) { j = nx - 1; continue; }
        if (a.startsWith("-")) _err(`unrecognized argument: ${a}`);
        if (args.key === null) { args.key = a; continue; }
        _err(`unexpected positional argument: ${a}`);
      }
      if (!args.key) _err("error: key is required");
      args.func = cmd_update_description;
      break;
    }
    case "update-priority": {
      args.key = null;
      args.priority = null;
      for (let j = 0; j < rest.length; j++) {
        const a = rest[j];
        if (a === "-h" || a === "--help") _die_help("update-priority", "usage: update-priority KEY --priority NAME\n");
        if (a === "--priority") { args.priority = rest[++j]; continue; }
        if (a.startsWith("-")) _err(`unrecognized argument: ${a}`);
        if (args.key === null) { args.key = a; continue; }
        _err(`unexpected positional argument: ${a}`);
      }
      if (!args.key) _err("error: key is required");
      if (!args.priority) _err("error: --priority is required");
      args.func = cmd_update_priority;
      break;
    }
    case "update-field": {
      args.key = null;
      args.field = null;
      args.value = null;
      for (let j = 0; j < rest.length; j++) {
        const a = rest[j];
        if (a === "-h" || a === "--help") _die_help("update-field", "usage: update-field KEY --field NAME --value V\n");
        if (a === "--field") { args.field = rest[++j]; continue; }
        if (a === "--value") { args.value = rest[++j]; continue; }
        if (a.startsWith("-")) _err(`unrecognized argument: ${a}`);
        if (args.key === null) { args.key = a; continue; }
        _err(`unexpected positional argument: ${a}`);
      }
      if (!args.key) _err("error: key is required");
      if (args.field === null) _err("error: --field is required");
      if (args.value === null) _err("error: --value is required");
      args.func = cmd_update_field;
      break;
    }
    case "fields": {
      args.grep = null;
      for (let j = 0; j < rest.length; j++) {
        const a = rest[j];
        if (a === "-h" || a === "--help") _die_help("fields", "usage: fields [--grep TEXT]\n");
        if (a === "--grep") { args.grep = rest[++j]; continue; }
        _err(`unrecognized argument: ${a}`);
      }
      args.func = cmd_fields;
      break;
    }
    case "create-meta": {
      args.project = null;
      args.type = null;
      args.grep = null;
      args.refresh = false;
      for (let j = 0; j < rest.length; j++) {
        const a = rest[j];
        if (a === "-h" || a === "--help") _die_help("create-meta", "usage: create-meta --project P --type T [--grep TEXT] [--refresh]\n");
        if (a === "--project") { args.project = rest[++j]; continue; }
        if (a === "--type") { args.type = rest[++j]; continue; }
        if (a === "--grep") { args.grep = rest[++j]; continue; }
        if (a === "--refresh") { args.refresh = true; continue; }
        _err(`unrecognized argument: ${a}`);
      }
      if (!args.project) _err("error: --project is required");
      if (!args.type) _err("error: --type is required");
      args.func = cmd_create_meta;
      break;
    }
    case "create": {
      args.project = null;
      args.type = null;
      args.summary = null;
      args.assignee = null;
      args.priority = null;
      args.labels = [];
      args.components = [];
      args.field = [];
      args.data = null;
      args.file = null;
      args.edit = false;
      for (let j = 0; j < rest.length; j++) {
        const a = rest[j];
        if (a === "-h" || a === "--help") _die_help("create", "usage: create --project P --type T --summary S [--assignee A] [--priority P] [--labels L...] [--components C...] [--field N=V]... [-d TEXT | -F FILE | --edit]\n");
        if (a === "--project") { args.project = rest[++j]; continue; }
        if (a === "--type") { args.type = rest[++j]; continue; }
        if (a === "--summary") { args.summary = rest[++j]; continue; }
        if (a === "--assignee") { args.assignee = rest[++j]; continue; }
        if (a === "--priority") { args.priority = rest[++j]; continue; }
        if (a === "--labels") {
          // nargs='*' — consume until next flag
          while (j + 1 < rest.length && !rest[j + 1].startsWith("-")) args.labels.push(rest[++j]);
          continue;
        }
        if (a === "--components") {
          while (j + 1 < rest.length && !rest[j + 1].startsWith("-")) args.components.push(rest[++j]);
          continue;
        }
        if (a === "--field") { args.field.push(rest[++j]); continue; }
        const nx = addBodyArgs(rest, j, args);
        if (nx !== null) { j = nx - 1; continue; }
        _err(`unrecognized argument: ${a}`);
      }
      if (!args.project) _err("error: --project is required");
      if (!args.type) _err("error: --type is required");
      if (!args.summary) _err("error: --summary is required");
      args.func = cmd_create;
      break;
    }
    case "link": {
      args.key = null;
      args.to = null;
      args.type = "Relates";
      for (let j = 0; j < rest.length; j++) {
        const a = rest[j];
        if (a === "-h" || a === "--help") _die_help("link", "usage: link KEY --to KEY [--type NAME]\n");
        if (a === "--to") { args.to = rest[++j]; continue; }
        if (a === "--type") { args.type = rest[++j]; continue; }
        if (a.startsWith("-")) _err(`unrecognized argument: ${a}`);
        if (args.key === null) { args.key = a; continue; }
        _err(`unexpected positional argument: ${a}`);
      }
      if (!args.key) _err("error: key is required");
      if (!args.to) _err("error: --to is required");
      args.func = cmd_link;
      break;
    }
    case "transitions": {
      args.key = null;
      for (let j = 0; j < rest.length; j++) {
        const a = rest[j];
        if (a === "-h" || a === "--help") _die_help("transitions", "usage: transitions KEY\n");
        if (a.startsWith("-")) _err(`unrecognized argument: ${a}`);
        if (args.key === null) { args.key = a; continue; }
        _err(`unexpected positional argument: ${a}`);
      }
      if (!args.key) _err("error: key is required");
      args.func = cmd_transitions;
      break;
    }
    case "transition": {
      args.key = null;
      args.to = null;
      args.id = null;
      for (let j = 0; j < rest.length; j++) {
        const a = rest[j];
        if (a === "-h" || a === "--help") _die_help("transition", "usage: transition KEY (--to NAME | --id ID)\n");
        if (a === "--to") { args.to = rest[++j]; continue; }
        if (a === "--id") { args.id = rest[++j]; continue; }
        if (a.startsWith("-")) _err(`unrecognized argument: ${a}`);
        if (args.key === null) { args.key = a; continue; }
        _err(`unexpected positional argument: ${a}`);
      }
      if (!args.key) _err("error: key is required");
      if ((args.to === null) === (args.id === null)) _err("error: one of --to/--id required");
      args.func = cmd_transition;
      break;
    }
    case "comment": {
      args.key = null;
      args.data = null;
      args.file = null;
      args.edit = false;
      for (let j = 0; j < rest.length; j++) {
        const a = rest[j];
        if (a === "-h" || a === "--help") _die_help("comment", "usage: comment KEY (-d TEXT | -F FILE | --edit)\n");
        const nx = addBodyArgs(rest, j, args);
        if (nx !== null) { j = nx - 1; continue; }
        if (a.startsWith("-")) _err(`unrecognized argument: ${a}`);
        if (args.key === null) { args.key = a; continue; }
        _err(`unexpected positional argument: ${a}`);
      }
      if (!args.key) _err("error: key is required");
      args.func = cmd_comment;
      break;
    }
    case "search": {
      args.jql = null;
      args.filter = null;
      args.limit = DEFAULT_SEARCH_LIMIT;
      args.next_page_token = null;
      for (let j = 0; j < rest.length; j++) {
        const a = rest[j];
        if (a === "-h" || a === "--help") _die_help("search", "usage: search [--jql JQL] [--filter ALIAS_OR_ID] [--limit N] [--next-page-token TOKEN]\n");
        if (a === "--jql") { args.jql = rest[++j]; continue; }
        if (a === "--filter") { args.filter = rest[++j]; continue; }
        if (a === "--limit") { args.limit = parseInt(rest[++j], 10); continue; }
        if (a === "--next-page-token") { args.next_page_token = rest[++j]; continue; }
        _err(`unrecognized argument: ${a}`);
      }
      args.func = cmd_search;
      break;
    }
    case "filter-save": {
      args.alias = null;
      args.id = null;
      for (let j = 0; j < rest.length; j++) {
        const a = rest[j];
        if (a === "-h" || a === "--help") _die_help("filter-save", "usage: filter-save ALIAS ID\n");
        if (a.startsWith("-")) _err(`unrecognized argument: ${a}`);
        if (args.alias === null) { args.alias = a; continue; }
        if (args.id === null) { args.id = a; continue; }
        _err(`unexpected positional argument: ${a}`);
      }
      if (!args.alias || !args.id) _err("error: alias and id are required");
      args.func = cmd_filter_save;
      break;
    }
    case "filters": {
      for (const a of rest) {
        if (a === "-h" || a === "--help") _die_help("filters", "usage: filters\n");
        _err(`unrecognized argument: ${a}`);
      }
      args.func = cmd_filters;
      break;
    }
    case "filter-show": {
      args.target = null;
      args.refresh = false;
      for (let j = 0; j < rest.length; j++) {
        const a = rest[j];
        if (a === "-h" || a === "--help") _die_help("filter-show", "usage: filter-show TARGET [--refresh]\n");
        if (a === "--refresh") { args.refresh = true; continue; }
        if (a.startsWith("-")) _err(`unrecognized argument: ${a}`);
        if (args.target === null) { args.target = a; continue; }
        _err(`unexpected positional argument: ${a}`);
      }
      if (!args.target) _err("error: target is required");
      args.func = cmd_filter_show;
      break;
    }
    case "filter-forget": {
      args.alias = null;
      for (let j = 0; j < rest.length; j++) {
        const a = rest[j];
        if (a === "-h" || a === "--help") _die_help("filter-forget", "usage: filter-forget ALIAS\n");
        if (a.startsWith("-")) _err(`unrecognized argument: ${a}`);
        if (args.alias === null) { args.alias = a; continue; }
        _err(`unexpected positional argument: ${a}`);
      }
      if (!args.alias) _err("error: alias is required");
      args.func = cmd_filter_forget;
      break;
    }
    default:
      _err(`unknown subcommand: ${args.cmd}`);
  }
  return args;
}

export async function main(argv: string[] = process.argv.slice(2)): Promise<number> {
  let args: any;
  try {
    args = parseArgs(argv);
  } catch (e: any) {
    process.stderr.write(`${e.message || e}\n`);
    return 2;
  }
  try {
    await args.func(args);
  } catch (e: any) {
    if (e instanceof JiraError) {
      process.stderr.write(`error: ${e.message}\n`);
      return 1;
    }
    throw e;
  }
  return 0;
}

if (import.meta.main) {
  main().then((code) => process.exit(code));
}
