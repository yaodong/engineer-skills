#!/usr/bin/env bun
// Confluence Cloud REST API helper for wiki page operations.
//
// Auth: env vars (HTTP Basic). Site/email are shared across Atlassian products:
//   - ATLASSIAN_BASE_URL    (e.g. https://yourcompany.atlassian.net)
//   - ATLASSIAN_EMAIL
//   - CONFLUENCE_API_TOKEN  (product-specific scoped token)
//   - ATLASSIAN_CLOUD_ID    (optional, auto-discovered)
//
// Page bodies are stored in Confluence "storage" format (XHTML-ish).
// This tool accepts Markdown on input and renders storage back to Markdown on output.

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { spawnSync } from "node:child_process";

const DEFAULT_SEARCH_LIMIT = 25;

function _resolve_cache_path(): string {
  const base = process.env.XDG_CACHE_HOME || path.join(os.homedir(), ".cache");
  const dir = path.join(base, "skills");
  fs.mkdirSync(dir, { recursive: true });
  return path.join(dir, "atlassian-confluence.toml");
}

export let CACHE_PATH: string = _resolve_cache_path();

export function _set_cache_path(p: string): void {
  CACHE_PATH = p;
}

export class ConfluenceError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConfluenceError";
  }
}

// Test seam.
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
  if (!url) throw new ConfluenceError("Set ATLASSIAN_BASE_URL (e.g. https://yourcompany.atlassian.net).");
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
    throw new ConfluenceError(
      `cloudId discovery failed at ${site}/_edge/tenant_info -> network error: ${e?.message ?? e}. ` +
        `Verify ATLASSIAN_BASE_URL points to your *.atlassian.net site.`
    );
  }
  if (!resp.ok) {
    throw new ConfluenceError(
      `cloudId discovery failed at ${site}/_edge/tenant_info -> HTTP ${resp.status}. ` +
        `Verify ATLASSIAN_BASE_URL points to your *.atlassian.net site.`
    );
  }
  const data = await resp.json();
  if (!data.cloudId) throw new ConfluenceError(`tenant_info did not return a cloudId: ${JSON.stringify(data)}`);
  return data.cloudId;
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
  return `https://api.atlassian.com/ex/confluence/${await _get_cloud_id()}`;
}

function _auth_header(): string {
  const email = process.env.ATLASSIAN_EMAIL;
  const token = process.env.CONFLUENCE_API_TOKEN;
  if (!email || !token) {
    throw new ConfluenceError(
      "Set ATLASSIAN_EMAIL and CONFLUENCE_API_TOKEN. Create a token at " +
        "https://id.atlassian.com/manage-profile/security/api-tokens"
    );
  }
  return "Basic " + Buffer.from(`${email}:${token}`).toString("base64");
}

function _explain_http_error(method: string, url: string, code: number, detail: string): string {
  if (code === 401) {
    return (
      `${method} ${url} -> 401 Unauthorized. ` +
      "Check ATLASSIAN_EMAIL and CONFLUENCE_API_TOKEN. If using a legacy " +
      "(unscoped) token, switch to a scoped token — this tool routes through " +
      "the api.atlassian.com gateway, which only accepts scoped tokens.\n" +
      detail
    );
  }
  if (code === 403) {
    return (
      `${method} ${url} -> 403 Forbidden. ` +
      "Token lacks permission on this space, or scoped token missing required scope.\n" +
      detail
    );
  }
  if (code === 404) {
    return (
      `${method} ${url} -> 404 Not Found. ` +
      "Page/space doesn't exist, or token can't see it.\n" +
      detail
    );
  }
  if (code === 409) {
    return (
      `${method} ${url} -> 409 Conflict. ` +
      "The page version you sent is stale. Re-fetch the page and retry with " +
      "the current version number.\n" +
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
    throw new ConfluenceError(`${method} ${url} -> network error: ${e?.message ?? e}`);
  }
  const text = await resp.text();
  if (!resp.ok) throw new ConfluenceError(_explain_http_error(method, url, resp.status, text));
  return text ? JSON.parse(text) : {};
}

export async function _request(method: string, p: string, body: any = null): Promise<any> {
  return deps._request(method, p, body);
}

// ---------- markdown -> Confluence storage ----------

const _MD_INLINE_PATTERN = /(`[^`]+`)|(\*\*[^*]+\*\*)|(\*[^*]+\*)|(\[[^\]]+\]\([^)]+\))/g;

function _esc(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#x27;");
}

function _md_inline_to_storage(text: string): string {
  const out: string[] = [];
  let pos = 0;
  let m: RegExpExecArray | null;
  _MD_INLINE_PATTERN.lastIndex = 0;
  while ((m = _MD_INLINE_PATTERN.exec(text)) !== null) {
    if (m.index > pos) out.push(_esc(text.slice(pos, m.index)));
    const token = m[0];
    if (token.startsWith("`")) out.push(`<code>${_esc(token.slice(1, -1))}</code>`);
    else if (token.startsWith("**")) out.push(`<strong>${_esc(token.slice(2, -2))}</strong>`);
    else if (token.startsWith("*")) out.push(`<em>${_esc(token.slice(1, -1))}</em>`);
    else if (token.startsWith("[")) {
      const lm = token.match(/\[([^\]]+)\]\(([^)]+)\)/);
      if (lm) out.push(`<a href="${_esc(lm[2])}">${_esc(lm[1])}</a>`);
    }
    pos = m.index + token.length;
  }
  if (pos < text.length) out.push(_esc(text.slice(pos)));
  return out.join("");
}

function _is_table_row(line: string): boolean {
  const s = line.trim();
  return s.startsWith("|") && s.endsWith("|") && (s.match(/\|/g) || []).length >= 2;
}

const _TABLE_SEP_CELL = /^:?-{3,}:?$/;

function _is_table_separator(line: string): boolean {
  const s = line.trim();
  if (!(s.startsWith("|") && s.endsWith("|"))) return false;
  const cells = s.replace(/^\|/, "").replace(/\|$/, "").split("|").map((c) => c.trim());
  return cells.length > 0 && cells.every((c) => _TABLE_SEP_CELL.test(c));
}

function _split_row(line: string): string[] {
  return line.trim().replace(/^\|/, "").replace(/\|$/, "").split("|").map((c) => c.trim());
}

function _starts_block(stripped: string): boolean {
  return (
    stripped.startsWith("#") ||
    stripped.startsWith("```") ||
    /^[-*]\s+/.test(stripped) ||
    /^\d+\.\s+/.test(stripped) ||
    _is_table_row(stripped)
  );
}

export function markdown_to_storage(md: string): string {
  const lines = md.split("\n");
  const out: string[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    const stripped = line.trim();

    if (!stripped) {
      i++;
      continue;
    }

    if (stripped.startsWith("```")) {
      const lang = stripped.slice(3).trim();
      const code_lines: string[] = [];
      i++;
      while (i < lines.length && !lines[i].trim().startsWith("```")) {
        code_lines.push(lines[i]);
        i++;
      }
      i++;
      const body = code_lines.join("\n");
      const macro =
        '<ac:structured-macro ac:name="code">' +
        (lang ? `<ac:parameter ac:name="language">${_esc(lang)}</ac:parameter>` : "") +
        `<ac:plain-text-body><![CDATA[${body}]]></ac:plain-text-body>` +
        "</ac:structured-macro>";
      out.push(macro);
      continue;
    }

    const hm = stripped.match(/^(#{1,6})\s+(.*)$/);
    if (hm) {
      const level = hm[1].length;
      out.push(`<h${level}>${_md_inline_to_storage(hm[2])}</h${level}>`);
      i++;
      continue;
    }

    if (/^[-*]\s+/.test(stripped)) {
      const items: string[] = [];
      while (i < lines.length && /^[-*]\s+/.test(lines[i].trim())) {
        const item_text = lines[i].trim().replace(/^[-*]\s+/, "");
        items.push(`<li>${_md_inline_to_storage(item_text)}</li>`);
        i++;
      }
      out.push(`<ul>${items.join("")}</ul>`);
      continue;
    }

    if (/^\d+\.\s+/.test(stripped)) {
      const items: string[] = [];
      while (i < lines.length && /^\d+\.\s+/.test(lines[i].trim())) {
        const item_text = lines[i].trim().replace(/^\d+\.\s+/, "");
        items.push(`<li>${_md_inline_to_storage(item_text)}</li>`);
        i++;
      }
      out.push(`<ol>${items.join("")}</ol>`);
      continue;
    }

    // pipe table
    if (_is_table_row(stripped) && i + 1 < lines.length && _is_table_separator(lines[i + 1])) {
      const header_cells = _split_row(lines[i]);
      i += 2;
      const body_rows: string[][] = [];
      while (i < lines.length && _is_table_row(lines[i]) && !_is_table_separator(lines[i])) {
        body_rows.push(_split_row(lines[i]));
        i++;
      }
      const thead =
        "<tr>" + header_cells.map((c) => `<th>${_md_inline_to_storage(c)}</th>`).join("") + "</tr>";
      const tbody = body_rows
        .map(
          (row) =>
            "<tr>" + row.map((c) => `<td>${_md_inline_to_storage(c)}</td>`).join("") + "</tr>"
        )
        .join("");
      out.push(`<table><tbody>${thead}${tbody}</tbody></table>`);
      continue;
    }

    const para_lines: string[] = [line];
    i++;
    while (i < lines.length && lines[i].trim() && !_starts_block(lines[i].trim())) {
      para_lines.push(lines[i]);
      i++;
    }
    const para_text = para_lines.map((l) => l.trim()).join(" ");
    out.push(`<p>${_md_inline_to_storage(para_text)}</p>`);
  }
  return out.join("");
}

// ---------- storage -> markdown ----------

// A minimal HTML tokenizer that emits the same events Python's HTMLParser exposes,
// scoped to the storage-format subset this tool handles.

type Handler = {
  handle_starttag(tag: string, attrs: Record<string, string>): void;
  handle_endtag(tag: string): void;
  handle_startendtag(tag: string, attrs: Record<string, string>): void;
  handle_data(data: string): void;
};

const _ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  "#39": "'",
  "#x27": "'",
  nbsp: " ",
};

function _decode_entities(text: string): string {
  return text.replace(/&(#x[0-9a-fA-F]+|#\d+|[a-zA-Z][a-zA-Z0-9]*);/g, (full, ent) => {
    if (ent.startsWith("#x") || ent.startsWith("#X")) {
      const cp = parseInt(ent.slice(2), 16);
      if (Number.isFinite(cp)) return String.fromCodePoint(cp);
      return full;
    }
    if (ent.startsWith("#")) {
      const cp = parseInt(ent.slice(1), 10);
      if (Number.isFinite(cp)) return String.fromCodePoint(cp);
      return full;
    }
    if (ent in _ENTITIES) return _ENTITIES[ent];
    return full;
  });
}

function _parse_attrs(s: string): Record<string, string> {
  // s is the inner attribute text of a tag (without the tag name).
  const attrs: Record<string, string> = {};
  const re = /([A-Za-z_:][A-Za-z0-9_.:\-]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+)))?/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(s)) !== null) {
    const name = m[1];
    const value = m[2] ?? m[3] ?? m[4] ?? "";
    attrs[name] = _decode_entities(value);
  }
  return attrs;
}

function _feed_html(html: string, h: Handler): void {
  let i = 0;
  const n = html.length;
  while (i < n) {
    const lt = html.indexOf("<", i);
    if (lt < 0) {
      if (i < n) h.handle_data(_decode_entities(html.slice(i)));
      break;
    }
    if (lt > i) h.handle_data(_decode_entities(html.slice(i, lt)));
    // Try to match a tag or a CDATA marker (CDATA already stripped upstream, but be safe).
    if (html.startsWith("<!--", lt)) {
      const end = html.indexOf("-->", lt + 4);
      i = end < 0 ? n : end + 3;
      continue;
    }
    if (html.startsWith("<![CDATA[", lt)) {
      const end = html.indexOf("]]>", lt + 9);
      const cdata = html.slice(lt + 9, end < 0 ? n : end);
      h.handle_data(cdata);
      i = end < 0 ? n : end + 3;
      continue;
    }
    if (html.startsWith("<!", lt) || html.startsWith("<?", lt)) {
      const end = html.indexOf(">", lt + 2);
      i = end < 0 ? n : end + 1;
      continue;
    }
    const end = html.indexOf(">", lt + 1);
    if (end < 0) {
      h.handle_data(html.slice(lt));
      break;
    }
    let inner = html.slice(lt + 1, end);
    if (inner.startsWith("/")) {
      // end tag
      const tag = inner.slice(1).trim().toLowerCase();
      h.handle_endtag(tag);
    } else {
      let selfClose = false;
      if (inner.endsWith("/")) {
        selfClose = true;
        inner = inner.slice(0, -1);
      }
      // Split tag name from attributes.
      const mTag = inner.match(/^([A-Za-z][A-Za-z0-9_.:\-]*)/);
      if (!mTag) {
        // malformed; ignore
      } else {
        const tag = mTag[1].toLowerCase();
        const rest = inner.slice(mTag[0].length);
        const attrs = _parse_attrs(rest);
        // convert to lowercase keys for consistency
        const lowerAttrs: Record<string, string> = {};
        for (const k of Object.keys(attrs)) lowerAttrs[k.toLowerCase()] = attrs[k];
        if (selfClose) h.handle_startendtag(tag, lowerAttrs);
        else h.handle_starttag(tag, lowerAttrs);
      }
    }
    i = end + 1;
  }
}

class StorageToMd implements Handler {
  parts: string[] = [];
  list_stack: [string, number][] = []; // ("ul"/"ol", index)
  in_code_block = false;
  code_lang = "";
  code_buffer: string[] = [];
  in_macro: string | null = null;
  in_macro_param: string | null = null;
  in_plain_body = false;
  // table state
  table_depth = 0;
  table_rows: string[][] = [];
  current_row: string[] | null = null;
  current_cell: string[] | null = null;
  row_has_th = false;
  header_row_idx: number | null = null;
  _last_href = "";

  private _emit(s: string): void {
    if (this.table_depth && this.current_cell !== null) this.current_cell.push(s);
    else if (!this.table_depth) this.parts.push(s);
  }

  private _newline_block(): void {
    if (!this.parts.length) return;
    const tail = this.parts.join("").slice(-2);
    if (tail.endsWith("\n\n")) return;
    if (tail.endsWith("\n")) this.parts.push("\n");
    else this.parts.push("\n\n");
  }

  private _newline_single(): void {
    if (!this.parts.length) return;
    if (!this.parts.join("").endsWith("\n")) this.parts.push("\n");
  }

  handle_starttag(tag: string, attrs: Record<string, string>): void {
    if (tag === "a") this._last_href = attrs["href"] || "";
    if (tag === "strong" || tag === "b") this._emit("**");
    else if (tag === "em" || tag === "i") this._emit("*");
    else if (tag === "code" && !this.in_code_block) this._emit("`");
    else if (tag === "a") this._emit("[");
    else if (tag.length === 2 && tag[0] === "h" && /^\d$/.test(tag[1])) {
      this._newline_block();
      this.parts.push("#".repeat(parseInt(tag[1], 10)) + " ");
    } else if (tag === "p") {
      this._newline_block();
    } else if (tag === "ul") {
      this._newline_block();
      this.list_stack.push(["ul", 0]);
    } else if (tag === "ol") {
      this._newline_block();
      this.list_stack.push(["ol", 0]);
    } else if (tag === "li") {
      this._newline_single();
      if (this.list_stack.length) {
        const top = this.list_stack[this.list_stack.length - 1];
        top[1] += 1;
        this.parts.push(top[0] === "ul" ? "- " : `${top[1]}. `);
      } else {
        this.parts.push("- ");
      }
    } else if (tag === "br") {
      this.parts.push("\n");
    } else if (tag === "hr") {
      this._newline_block();
      this.parts.push("---");
    } else if (tag === "ac:structured-macro") {
      this.in_macro = attrs["ac:name"] || null;
      if (this.in_macro === "code") {
        this.in_code_block = true;
        this.code_lang = "";
        this.code_buffer = [];
      }
    } else if (tag === "ac:parameter") {
      this.in_macro_param = attrs["ac:name"] || null;
    } else if (tag === "ac:plain-text-body") {
      this.in_plain_body = true;
    } else if (tag === "table") {
      this._newline_block();
      this.table_depth += 1;
      this.table_rows = [];
      this.current_row = null;
      this.current_cell = null;
      this.row_has_th = false;
      this.header_row_idx = null;
    } else if (tag === "tr" && this.table_depth) {
      this.current_row = [];
      this.row_has_th = false;
    } else if ((tag === "td" || tag === "th") && this.table_depth) {
      this.current_cell = [];
      if (tag === "th") this.row_has_th = true;
    }
    // other tags ignored on open
  }

  handle_endtag(tag: string): void {
    if (tag === "strong" || tag === "b") this._emit("**");
    else if (tag === "em" || tag === "i") this._emit("*");
    else if (tag === "code" && !this.in_code_block) this._emit("`");
    else if (tag === "a") {
      const href = this._last_href;
      this._emit(`](${href})`);
    } else if (tag === "li") {
      this.parts.push("\n");
    } else if (tag === "p" || (tag.length === 2 && tag[0] === "h" && /^\d$/.test(tag[1]))) {
      this.parts.push("\n");
    } else if (tag === "ul" || tag === "ol") {
      if (this.list_stack.length) this.list_stack.pop();
      this.parts.push("\n");
    } else if (tag === "ac:structured-macro") {
      if (this.in_macro === "code") {
        const code = this.code_buffer.join("");
        this._newline_block();
        this.parts.push(`\`\`\`${this.code_lang}\n${code}\n\`\`\`\n`);
        this.in_code_block = false;
        this.code_lang = "";
        this.code_buffer = [];
      }
      this.in_macro = null;
    } else if (tag === "ac:parameter") {
      this.in_macro_param = null;
    } else if (tag === "ac:plain-text-body") {
      this.in_plain_body = false;
    } else if ((tag === "td" || tag === "th") && this.table_depth && this.current_cell !== null) {
      let cell_text = this.current_cell.join("").trim();
      cell_text = cell_text.replace(/\s+/g, " ");
      if (this.current_row !== null) this.current_row.push(cell_text);
      this.current_cell = null;
    } else if (tag === "tr" && this.table_depth && this.current_row !== null) {
      if (this.row_has_th && this.header_row_idx === null) this.header_row_idx = this.table_rows.length;
      this.table_rows.push(this.current_row);
      this.current_row = null;
    } else if (tag === "table" && this.table_depth) {
      this.table_depth -= 1;
      this._flush_table();
    }
  }

  handle_startendtag(tag: string, _attrs: Record<string, string>): void {
    if (tag === "br") this.parts.push("\n");
    else if (tag === "hr") {
      this._newline_block();
      this.parts.push("---\n");
    }
  }

  handle_data(data: string): void {
    if (this.in_code_block && this.in_plain_body) {
      this.code_buffer.push(data);
      return;
    }
    if (this.in_macro_param === "language" && this.in_macro === "code") {
      this.code_lang = data.trim();
      return;
    }
    if (this.table_depth && this.current_cell !== null) {
      this.current_cell.push(data);
      return;
    }
    if (this.table_depth) return;
    this.parts.push(data);
  }

  private _flush_table(): void {
    const rows = this.table_rows;
    if (!rows.length) return;
    let header: string[];
    let body: string[][];
    if (this.header_row_idx === null) {
      header = rows[0];
      body = rows.slice(1);
    } else {
      header = rows[this.header_row_idx];
      body = rows.filter((_r, i) => i !== this.header_row_idx);
    }
    const n = Math.max(header.length, ...body.map((r) => r.length), 0);
    header = [...header, ...Array(n - header.length).fill("")];
    body = body.map((r) => [...r, ...Array(n - r.length).fill("")]);
    this._newline_block();
    this.parts.push("| " + header.join(" | ") + " |\n");
    this.parts.push("| " + Array(n).fill("---").join(" | ") + " |\n");
    for (const r of body) this.parts.push("| " + r.join(" | ") + " |\n");
    this.parts.push("\n");
    this.table_rows = [];
    this.header_row_idx = null;
  }
}

const _CDATA_RE = /<!\[CDATA\[([\s\S]*?)\]\]>/g;

export function storage_to_markdown(storage: string | null | undefined): string {
  if (!storage) return "";
  const cdata_bodies: string[] = [];
  const prepared = storage.replace(_CDATA_RE, (_full, body: string) => {
    cdata_bodies.push(body);
    return `\x00CDATA${cdata_bodies.length - 1}\x00`;
  });
  const parser = new StorageToMd();
  _feed_html(prepared, parser);
  let text = parser.parts.join("");
  text = text.replace(/\x00CDATA(\d+)\x00/g, (_full, i) => {
    const idx = parseInt(i, 10);
    return cdata_bodies[idx] ?? "";
  });
  text = text.replace(/\n{3,}/g, "\n\n");
  return text.trim();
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
  if (chosen.length > 1) throw new ConfluenceError("Use only one of -d / -F / --edit.");
  if (args.data !== null && args.data !== undefined) return args.data;
  if (args.file !== null && args.file !== undefined) {
    if (args.file === "-") return fs.readFileSync(0, "utf8");
    return fs.readFileSync(args.file, "utf8");
  }
  if (args.edit) return _edit_in_editor(prefill);
  throw new ConfluenceError("Provide one of -d / -F / --edit.");
}

export function _edit_in_editor(prefill: string): string {
  const editor = process.env.EDITOR || "vi";
  const tmpPath = path.join(os.tmpdir(), `confluence-edit-${process.pid}-${Date.now()}.md`);
  fs.writeFileSync(tmpPath, prefill);
  try {
    const res = spawnSync(editor, [tmpPath], { stdio: "inherit" });
    if (res.status !== 0) throw new ConfluenceError(`Editor exited with status ${res.status}`);
    const content = fs.readFileSync(tmpPath, "utf8");
    return content.trim() + "\n";
  } finally {
    try {
      fs.unlinkSync(tmpPath);
    } catch {}
  }
}

// ---------- cache ----------

const CACHE_TABLES = ["tenant"] as const;

function _parse_toml(text: string): Record<string, Record<string, string>> {
  const result: Record<string, Record<string, string>> = {};
  let current: Record<string, string> | null = null;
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

export function _load_cache(): Record<string, Record<string, string>> {
  if (!fs.existsSync(CACHE_PATH)) {
    const empty: Record<string, Record<string, string>> = {};
    for (const t of CACHE_TABLES) empty[t] = {};
    return empty;
  }
  const data = _parse_toml(fs.readFileSync(CACHE_PATH, "utf8"));
  for (const t of CACHE_TABLES) if (!(t in data)) data[t] = {};
  return data;
}

export function _save_cache(cache: Record<string, Record<string, string>>): void {
  const lines: string[] = ["# Auto-generated by confluence_api.ts. Site-specific cache; do not commit.\n"];
  for (const table of CACHE_TABLES) {
    const tbl = cache[table];
    if (!tbl || Object.keys(tbl).length === 0) continue;
    lines.push(`\n[${table}]\n`);
    for (const k of Object.keys(tbl).sort()) {
      lines.push(`"${k}" = "${tbl[k]}"\n`);
    }
  }
  fs.writeFileSync(CACHE_PATH, lines.join(""));
}

// ---------- formatting helpers ----------

function _print_json(obj: any): void {
  console.log(JSON.stringify(obj, null, 2));
}

function _page_url(page: any): string {
  const links = page._links || {};
  const webui = links.webui;
  if (webui) return `${_site_url()}/wiki${webui}`;
  const pid = page.id || "";
  return `${_site_url()}/wiki/pages/viewpage.action?pageId=${pid}`;
}

// ---------- subcommand handlers ----------

async function cmd_view(args: any): Promise<void> {
  const p = `/wiki/api/v2/pages/${args.id}?body-format=storage`;
  const page = await _request("GET", p);
  console.log(`ID:        ${page.id}`);
  console.log(`Title:     ${page.title || ""}`);
  console.log(`Space:     ${page.spaceId || "?"}`);
  console.log(`Status:    ${page.status || "?"}`);
  const version = page.version || {};
  console.log(`Version:   ${version.number || "?"}  (${version.createdAt || "?"})`);
  console.log(`URL:       ${_page_url(page)}`);
  console.log();
  console.log("Body:");
  console.log("-".repeat(60));
  const body = page.body?.storage?.value || "";
  console.log(storage_to_markdown(body) || "(empty)");
}

async function cmd_save(args: any): Promise<void> {
  const page = await _request("GET", `/wiki/api/v2/pages/${args.id}?body-format=storage`);
  const body = page.body?.storage?.value || "";
  const md = storage_to_markdown(body);
  const title = page.title || "";
  const out_path = args.output;
  if (out_path === "-") {
    if (title) console.log(`# ${title}\n`);
    console.log(md);
  } else {
    let content = "";
    if (title) content += `# ${title}\n\n`;
    content += md;
    if (!md.endsWith("\n")) content += "\n";
    fs.writeFileSync(out_path, content);
    _print_json({ id: args.id, title, saved_to: out_path });
  }
}

async function cmd_update(args: any): Promise<void> {
  const current = await _request("GET", `/wiki/api/v2/pages/${args.id}?body-format=storage`);
  const cur_version = current.version?.number || 0;
  const cur_title = current.title || "";
  const cur_status = current.status || "current";
  const cur_body = current.body?.storage?.value || "";

  const prefill = args.edit ? storage_to_markdown(cur_body) : "";
  const md = _resolve_body(args, prefill);
  const storage = markdown_to_storage(md);

  const new_title = args.title || cur_title;
  const body = {
    id: args.id,
    status: cur_status,
    title: new_title,
    body: { representation: "storage", value: storage },
    version: { number: cur_version + 1, message: args.message || "" },
  };
  const resp = await _request("PUT", `/wiki/api/v2/pages/${args.id}`, body);
  _print_json({
    id: args.id,
    title: new_title,
    version: resp.version?.number,
    url: _page_url(resp),
  });
}

async function cmd_comments(args: any): Promise<void> {
  const sections: [string, any[]][] = [];

  const footer = await _request(
    "GET",
    `/wiki/api/v2/pages/${args.id}/footer-comments?body-format=storage&limit=${args.limit}`
  );
  sections.push(["Footer comments", footer.results || []]);

  if (args.inline) {
    const inline = await _request(
      "GET",
      `/wiki/api/v2/pages/${args.id}/inline-comments?body-format=storage&limit=${args.limit}`
    );
    sections.push(["Inline comments", inline.results || []]);
  }

  for (const [label, results] of sections) {
    console.log(`${label}: ${results.length}`);
    console.log("-".repeat(60));
    if (!results.length) console.log("(none)");
    for (const c of results) {
      const cid = c.id;
      const ver = c.version || {};
      const author = ver.authorId || "?";
      const created = ver.createdAt || "";
      const body = c.body?.storage?.value || "";
      console.log(`\n[id=${cid}  author=${author}  @ ${created}]`);
      console.log(storage_to_markdown(body));
    }
    console.log();
  }
}

async function cmd_reply(args: any): Promise<void> {
  const md = _resolve_body(args);
  const storage = markdown_to_storage(md);
  const body = {
    parentCommentId: args.comment_id,
    body: { representation: "storage", value: storage },
  };
  const resp = await _request("POST", "/wiki/api/v2/footer-comments", body);
  _print_json({ id: resp.id, parent: args.comment_id, page_id: resp.pageId });
}

async function cmd_comment(args: any): Promise<void> {
  const md = _resolve_body(args);
  const storage = markdown_to_storage(md);
  const body = {
    pageId: args.id,
    body: { representation: "storage", value: storage },
  };
  const resp = await _request("POST", "/wiki/api/v2/footer-comments", body);
  _print_json({ id: resp.id, page_id: args.id });
}

async function cmd_search(args: any): Promise<void> {
  let cql = args.cql;
  if (args.mine) {
    const clause = "type = page AND creator = currentUser()";
    cql = cql ? `(${cql}) AND ${clause}` : clause;
  }
  if (!cql) throw new ConfluenceError("Provide --cql or --mine.");
  const qs = new URLSearchParams();
  qs.append("cql", cql);
  qs.append("limit", String(args.limit));
  const resp = await _request("GET", `/wiki/rest/api/search?${qs.toString()}`);
  const results = resp.results || [];
  for (const r of results) {
    const content = r.content || {};
    const title = r.title || content.title || "(untitled)";
    const ctype = content.type || "?";
    const cid = content.id || "?";
    const space = content.space?.key || "?";
    console.log(`  ${String(cid).padEnd(10)}  [${String(ctype).padEnd(7)}]  ${String(space).padEnd(8)}  ${title}`);
  }
  if (!results.length) console.log("(no results)");
}

// ---------- CLI parsing ----------

const HELP = `usage: confluence_api.ts SUBCOMMAND ...

Confluence Cloud helper.

Subcommands:
  view      Show a page (Markdown render of body)
  save      Save a page body to a Markdown file
  update    Replace page body (Markdown → storage). Optionally retitle.
  comments  List comments on a page
  comment   Add a top-level footer comment to a page
  reply     Reply to an existing footer comment
  search    Search via CQL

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
  if (a === "-d" || a === "--data") { args.data = argv[++i]; return i + 1; }
  if (a === "-F" || a === "--file") { args.file = argv[++i]; return i + 1; }
  if (a === "--edit") { args.edit = true; return i + 1; }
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
      args.id = null;
      for (const a of rest) {
        if (a === "-h" || a === "--help") _die_help("view", "usage: view ID\n");
        if (a.startsWith("-")) _err(`unrecognized argument: ${a}`);
        if (args.id === null) { args.id = a; continue; }
        _err(`unexpected positional argument: ${a}`);
      }
      if (!args.id) _err("error: id is required");
      args.func = cmd_view;
      break;
    }
    case "save": {
      args.id = null;
      args.output = null;
      for (let j = 0; j < rest.length; j++) {
        const a = rest[j];
        if (a === "-h" || a === "--help") _die_help("save", "usage: save ID -o OUTPUT\n");
        if (a === "-o" || a === "--output") { args.output = rest[++j]; continue; }
        if (a.startsWith("-")) _err(`unrecognized argument: ${a}`);
        if (args.id === null) { args.id = a; continue; }
        _err(`unexpected positional argument: ${a}`);
      }
      if (!args.id) _err("error: id is required");
      if (!args.output) _err("error: -o/--output is required");
      args.func = cmd_save;
      break;
    }
    case "update": {
      args.id = null;
      args.title = null;
      args.message = null;
      args.data = null;
      args.file = null;
      args.edit = false;
      for (let j = 0; j < rest.length; j++) {
        const a = rest[j];
        if (a === "-h" || a === "--help") _die_help("update", "usage: update ID [--title T] [--message M] (-d TEXT | -F FILE | --edit)\n");
        if (a === "--title") { args.title = rest[++j]; continue; }
        if (a === "--message") { args.message = rest[++j]; continue; }
        const nx = addBodyArgs(rest, j, args);
        if (nx !== null) { j = nx - 1; continue; }
        if (a.startsWith("-")) _err(`unrecognized argument: ${a}`);
        if (args.id === null) { args.id = a; continue; }
        _err(`unexpected positional argument: ${a}`);
      }
      if (!args.id) _err("error: id is required");
      args.func = cmd_update;
      break;
    }
    case "comments": {
      args.id = null;
      args.inline = false;
      args.limit = DEFAULT_SEARCH_LIMIT;
      for (let j = 0; j < rest.length; j++) {
        const a = rest[j];
        if (a === "-h" || a === "--help") _die_help("comments", "usage: comments ID [--inline] [--limit N]\n");
        if (a === "--inline") { args.inline = true; continue; }
        if (a === "--limit") { args.limit = parseInt(rest[++j], 10); continue; }
        if (a.startsWith("-")) _err(`unrecognized argument: ${a}`);
        if (args.id === null) { args.id = a; continue; }
        _err(`unexpected positional argument: ${a}`);
      }
      if (!args.id) _err("error: id is required");
      args.func = cmd_comments;
      break;
    }
    case "comment": {
      args.id = null;
      args.data = null;
      args.file = null;
      args.edit = false;
      for (let j = 0; j < rest.length; j++) {
        const a = rest[j];
        if (a === "-h" || a === "--help") _die_help("comment", "usage: comment ID (-d TEXT | -F FILE | --edit)\n");
        const nx = addBodyArgs(rest, j, args);
        if (nx !== null) { j = nx - 1; continue; }
        if (a.startsWith("-")) _err(`unrecognized argument: ${a}`);
        if (args.id === null) { args.id = a; continue; }
        _err(`unexpected positional argument: ${a}`);
      }
      if (!args.id) _err("error: id is required");
      args.func = cmd_comment;
      break;
    }
    case "reply": {
      args.comment_id = null;
      args.data = null;
      args.file = null;
      args.edit = false;
      for (let j = 0; j < rest.length; j++) {
        const a = rest[j];
        if (a === "-h" || a === "--help") _die_help("reply", "usage: reply COMMENT_ID (-d TEXT | -F FILE | --edit)\n");
        const nx = addBodyArgs(rest, j, args);
        if (nx !== null) { j = nx - 1; continue; }
        if (a.startsWith("-")) _err(`unrecognized argument: ${a}`);
        if (args.comment_id === null) { args.comment_id = a; continue; }
        _err(`unexpected positional argument: ${a}`);
      }
      if (!args.comment_id) _err("error: comment_id is required");
      args.func = cmd_reply;
      break;
    }
    case "search": {
      args.cql = null;
      args.mine = false;
      args.limit = DEFAULT_SEARCH_LIMIT;
      for (let j = 0; j < rest.length; j++) {
        const a = rest[j];
        if (a === "-h" || a === "--help") _die_help("search", "usage: search [--cql CQL] [--mine] [--limit N]\n");
        if (a === "--cql") { args.cql = rest[++j]; continue; }
        if (a === "--mine") { args.mine = true; continue; }
        if (a === "--limit") { args.limit = parseInt(rest[++j], 10); continue; }
        _err(`unrecognized argument: ${a}`);
      }
      args.func = cmd_search;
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
    if (e instanceof ConfluenceError) {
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
