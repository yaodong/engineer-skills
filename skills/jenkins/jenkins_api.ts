#!/usr/bin/env bun
/**
 * Jenkins REST API helper: list jobs, check builds, trigger, fetch logs.
 *
 * Auth via HTTP Basic from env vars:
 *   - JENKINS_BASE_URL   (e.g. https://ci.example.com)
 *   - JENKINS_USER       (username the API token belongs to)
 *   - JENKINS_API_TOKEN  (user-scoped API token)
 *
 * Jenkins API tokens are user-scoped; token-only auth is rejected, so the
 * username is required.
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

export const DEFAULT_HISTORY_LIMIT = 10;

export const FOLDER_CLASSES = new Set<string>([
  "com.cloudbees.hudson.plugins.folder.Folder",
  "org.jenkinsci.plugins.workflow.multibranch.WorkflowMultiBranchProject",
  "jenkins.branch.OrganizationFolder",
]);

function _resolveCachePath(): string {
  // Cache lives in ~/.cache/skills/, outside the write-protected ~/.claude/.
  const xdg = process.env.XDG_CACHE_HOME;
  const base = path.join(xdg && xdg.length > 0 ? xdg : path.join(os.homedir(), ".cache"), "skills");
  fs.mkdirSync(base, { recursive: true });
  return path.join(base, "jenkins.toml");
}

export let CACHE_PATH: string = _resolveCachePath();

// Test hook: allow overriding CACHE_PATH from tests.
export function _setCachePath(p: string): void {
  CACHE_PATH = p;
}

export class JenkinsError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "JenkinsError";
  }
}

// ---------- auth & http ----------

export function _base_url(): string {
  const url = process.env.JENKINS_BASE_URL;
  if (!url) {
    throw new JenkinsError("Set JENKINS_BASE_URL (e.g. https://ci.example.com).");
  }
  return url.replace(/\/+$/, "");
}

export function _auth_header(): string {
  const user = process.env.JENKINS_USER;
  const token = process.env.JENKINS_API_TOKEN;
  if (!user || !token) {
    throw new JenkinsError(
      "Set JENKINS_USER and JENKINS_API_TOKEN. Create a token at " +
        "<JENKINS_BASE_URL>/user/<you>/configure -> API Token.",
    );
  }
  const encoded = Buffer.from(`${user}:${token}`, "utf-8").toString("base64");
  return `Basic ${encoded}`;
}

function _explain_http_error(method: string, url: string, code: number, detail: string): string {
  if (code === 401 || code === 403) {
    return (
      `${method} ${url} -> HTTP ${code}. ` +
      "Check JENKINS_USER / JENKINS_API_TOKEN and that the user has " +
      "permission for this job.\n" +
      detail
    );
  }
  if (code === 404) {
    return (
      `${method} ${url} -> 404 Not Found. ` +
      "Job may be renamed or removed — try `list --refresh`.\n" +
      detail
    );
  }
  return `${method} ${url} -> HTTP ${code}\n${detail}`;
}

export interface RequestOptions {
  data?: Uint8Array | null;
  headers?: Record<string, string>;
  parse_json?: boolean;
}

/**
 * Call the Jenkins API. `path` may be absolute (http...) or root-relative.
 *
 * Returns parsed JSON when parse_json is true, else the raw decoded text.
 */
export async function _request(
  method: string,
  pathOrUrl: string,
  opts: RequestOptions = {},
): Promise<any> {
  const parseJson = opts.parse_json !== false;
  const url = pathOrUrl.startsWith("http") ? pathOrUrl : `${_base_url()}${pathOrUrl}`;
  const headers: Record<string, string> = {
    Authorization: _auth_header(),
  };
  if (parseJson) {
    headers["Accept"] = "application/json";
  }
  if (opts.headers) {
    for (const [k, v] of Object.entries(opts.headers)) {
      headers[k] = v;
    }
  }
  let resp: Response;
  try {
    // Bun's fetch: pass body directly. For GET, omit body.
    const init: RequestInit = { method, headers };
    if (opts.data !== undefined && opts.data !== null) {
      init.body = opts.data;
    }
    resp = await fetch(url, init);
  } catch (e: any) {
    const reason = e?.message ?? String(e);
    throw new JenkinsError(`${method} ${url} -> network error: ${reason}`);
  }
  if (!resp.ok) {
    const detail = await resp.text().catch(() => "");
    throw new JenkinsError(_explain_http_error(method, url, resp.status, detail));
  }
  const text = await resp.text();
  if (!parseJson) {
    return text;
  }
  return text ? JSON.parse(text) : {};
}

/**
 * POST and return the `Location` response header (the queue item URL).
 *
 * Jenkins answers a build trigger with 201 or 302 and a `Location` pointing
 * at the queue item; the body is empty. Bun's fetch supports `redirect: "manual"`
 * so the original `Location` header survives instead of being chased. Returns
 * null if absent.
 */
export async function _post_for_location(
  pathOrUrl: string,
  opts: { data?: Uint8Array | null; headers?: Record<string, string> } = {},
): Promise<string | null> {
  const url = pathOrUrl.startsWith("http") ? pathOrUrl : `${_base_url()}${pathOrUrl}`;
  const headers: Record<string, string> = {
    Authorization: _auth_header(),
  };
  if (opts.headers) {
    for (const [k, v] of Object.entries(opts.headers)) {
      headers[k] = v;
    }
  }
  let resp: Response;
  try {
    const init: RequestInit = { method: "POST", headers, redirect: "manual" };
    if (opts.data !== undefined && opts.data !== null) {
      init.body = opts.data;
    }
    resp = await fetch(url, init);
  } catch (e: any) {
    const reason = e?.message ?? String(e);
    throw new JenkinsError(`POST ${url} -> network error: ${reason}`);
  }
  // With redirect: "manual", a 3xx surfaces as an opaqueredirect response but
  // in Bun the response is available with status set. Also 201s pass through.
  const status = resp.status;
  const isRedirect = status === 301 || status === 302 || status === 303 || status === 307 || status === 308;
  if (resp.ok || isRedirect) {
    return resp.headers.get("Location") ?? resp.headers.get("location");
  }
  const detail = await resp.text().catch(() => "");
  throw new JenkinsError(_explain_http_error("POST", url, status, detail));
}

/**
 * Fetch a CSRF crumb. Returns [header_name, value] or null if disabled.
 */
export async function _get_crumb(): Promise<[string, string] | null> {
  let data: any;
  try {
    data = await _request("GET", "/crumbIssuer/api/json");
  } catch (e) {
    if (e instanceof JenkinsError && String(e.message).includes("404")) {
      return null;
    }
    throw e;
  }
  const field = data?.crumbRequestField;
  const crumb = data?.crumb;
  if (!field || !crumb) {
    return null;
  }
  return [field, crumb];
}

// ---------- job path <-> url ----------

/**
 * Convert 'team-a/service/deploy' to '/job/team-a/job/service/job/deploy'.
 *
 * Each segment is percent-encoded individually so names with spaces or
 * special characters produce valid URLs.
 */
export function _path_to_job_url(p: string): string {
  const trimmed = p.replace(/^\/+|\/+$/g, "");
  const segments = trimmed.split("/").filter((s) => s.length > 0);
  const encoded = segments.map((s) => encodeURIComponent(s));
  return encoded.map((s) => `/job/${s}`).join("");
}

// ---------- folder recursion ----------

const _TREE_QUERY = "jobs[name,url,_class,jobs[name,url,_class,jobs[name,url,_class]]]";

export interface JobNode {
  name?: string;
  url?: string;
  _class?: string;
  jobs?: JobNode[];
}

/**
 * A folder is anything that contains (or can contain) child jobs.
 *
 * `jobs` present  -> definitely a folder (children already known).
 * folder _class   -> a folder whose children weren't expanded at this depth.
 */
export function _is_folder(item: JobNode): boolean {
  if (Array.isArray(item.jobs)) {
    return true;
  }
  const cls = item._class ?? "";
  return FOLDER_CLASSES.has(cls) || cls.endsWith("Folder");
}

export interface JobRecord {
  path: string;
  url: string;
}

/**
 * Walk a job tree into a flat list of {path, url} for leaf jobs.
 *
 * Folders are recursed into. When a folder appears without its `jobs` array
 * (the requested tree depth was exhausted), fetch its children with another
 * tree request keyed on the folder's own url.
 */
export async function _flatten_jobs(node: JobNode, prefix: string = ""): Promise<JobRecord[]> {
  const out: JobRecord[] = [];
  const items = Array.isArray(node.jobs) ? node.jobs : [];
  for (let item of items) {
    const name = item.name ?? "";
    const p = prefix ? `${prefix}/${name}` : name;
    if (_is_folder(item)) {
      if (!Array.isArray(item.jobs)) {
        // depth boundary: fetch this folder's subtree
        const child = await _request(
          "GET",
          `${(item.url ?? "").replace(/\/+$/, "")}/api/json?tree=${_TREE_QUERY}`,
        );
        item = { ...item, jobs: (child?.jobs ?? []) as JobNode[] };
      }
      const nested = await _flatten_jobs(item, p);
      out.push(...nested);
    } else {
      out.push({ path: p, url: item.url ?? "" });
    }
  }
  return out;
}

// ---------- cache ----------

/** Quote a string for TOML using JSON's escaping (TOML-compatible). */
function _toml_str(s: string): string {
  return JSON.stringify(s);
}

/**
 * Very small TOML parser: understands top-level `key = "string"` assignments
 * and `[[jobs]]` arrays of tables with `path` and `url` string fields.
 * Only handles the file shape emitted by _save_cache — not a general parser.
 */
function _parse_cache_toml(text: string): { base_url?: string; jobs: JobRecord[] } {
  const lines = text.split(/\r?\n/);
  let baseUrl: string | undefined;
  const jobs: JobRecord[] = [];
  let current: Partial<JobRecord> | null = null;

  const flush = () => {
    if (current) {
      jobs.push({ path: current.path ?? "", url: current.url ?? "" });
      current = null;
    }
  };

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    if (line === "[[jobs]]") {
      flush();
      current = {};
      continue;
    }
    const m = line.match(/^([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/);
    if (!m) continue;
    const key = m[1];
    const rawVal = m[2];
    let value: string;
    try {
      // Values were emitted via JSON.stringify, so JSON.parse round-trips.
      value = JSON.parse(rawVal);
    } catch {
      continue;
    }
    if (current) {
      if (key === "path") current.path = value;
      else if (key === "url") current.url = value;
    } else {
      if (key === "base_url") baseUrl = value;
    }
  }
  flush();
  return { base_url: baseUrl, jobs };
}

/** Return [base_url, jobs]. Missing/unreadable cache yields [null, []]. */
export function _load_cache(): [string | null, JobRecord[]] {
  if (!fs.existsSync(CACHE_PATH)) {
    return [null, []];
  }
  const text = fs.readFileSync(CACHE_PATH, "utf-8");
  const data = _parse_cache_toml(text);
  const jobs: JobRecord[] = data.jobs.map((j) => ({
    path: j.path ?? "",
    url: j.url ?? "",
  }));
  return [data.base_url ?? null, jobs];
}

export function _save_cache(base_url: string, jobs: JobRecord[]): void {
  const now = new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
  const parts: string[] = [
    "# Auto-generated by jenkins_api.ts. Single-server cache; safe to delete.\n",
    `base_url = ${_toml_str(base_url)}\n`,
    `refreshed_at = ${_toml_str(now)}\n`,
  ];
  for (const j of jobs) {
    parts.push("\n[[jobs]]\n");
    parts.push(`path = ${_toml_str(j.path)}\n`);
    parts.push(`url = ${_toml_str(j.url)}\n`);
  }
  fs.writeFileSync(CACHE_PATH, parts.join(""), { encoding: "utf-8" });
}

/** Cached jobs if the cache was built for the current JENKINS_BASE_URL. */
export function _cached_jobs_for_current_base(): JobRecord[] | null {
  const [base, jobs] = _load_cache();
  if (base !== null && base === _base_url()) {
    return jobs;
  }
  return null;
}

// ---------- commands ----------

/** Live-fetch the full recursive job list from Jenkins. */
export async function _fetch_all_jobs(): Promise<JobRecord[]> {
  const root = await _request("GET", `/api/json?tree=${_TREE_QUERY}`);
  return _flatten_jobs(root);
}

/**
 * Validate a job path against the cache and return its cached record
 * ({path, url}). Callers reuse the API `url` Jenkins handed us instead of
 * rebuilding it from the path — a job/folder's API URL can differ from its
 * display path, so reconstruction is fragile.
 */
export function _resolve_job(p: string): JobRecord {
  const norm = p.replace(/^\/+|\/+$/g, "");
  const cached = _cached_jobs_for_current_base();
  if (cached === null) {
    throw new JenkinsError(`No job cache for ${_base_url()}. Run \`list\` first to build it.`);
  }
  for (const j of cached) {
    if (j.path === norm) {
      return j;
    }
  }
  throw new JenkinsError(
    `Job '${norm}' not found in cache. It may be new or renamed — ` +
      "run `list --refresh` to rebuild, then retry.",
  );
}

/**
 * Absolute base URL for a job's API calls, with no trailing slash.
 *
 * Prefers the cached `url` from Jenkins; falls back to reconstructing it from
 * the path only when a cache lacks the url (e.g. an older cache file).
 */
export function _job_api_base(job: JobRecord): string {
  const url = job.url;
  if (url) {
    return url.replace(/\/+$/, "");
  }
  return `${_base_url()}${_path_to_job_url(job.path)}`;
}

export interface ListArgs {
  refresh: boolean;
}

export async function cmd_list(args: ListArgs): Promise<void> {
  let jobs: JobRecord[];
  if (args.refresh) {
    jobs = await _fetch_all_jobs();
    _save_cache(_base_url(), jobs);
  } else {
    const cached = _cached_jobs_for_current_base();
    if (cached === null) {
      jobs = await _fetch_all_jobs();
      _save_cache(_base_url(), jobs);
    } else {
      jobs = cached;
    }
  }
  for (const j of jobs) {
    console.log(j.path);
  }
  process.stderr.write(`\n${jobs.length} job(s). Cache: ${CACHE_PATH}\n`);
}

export function _format_build(b: any): string {
  const num = b?.number;
  const building = !!b?.building;
  const result: string = building ? "RUNNING" : b?.result || "UNKNOWN";
  const ts: number | undefined = b?.timestamp;
  let when = "";
  if (ts) {
    const d = new Date(ts);
    const pad = (n: number) => String(n).padStart(2, "0");
    when =
      `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ` +
      `${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}Z`;
  }
  const durMs: number = b?.duration || 0;
  const dur = durMs ? `${Math.floor(durMs / 1000)}s` : "-";
  const numStr = `#${num}`.padEnd(7, " ");
  const resStr = result.padEnd(9, " ");
  return `${numStr} ${resStr} ${when}  (${dur})`;
}

export interface StatusArgs {
  job: string;
  n: number;
}

export async function cmd_status(args: StatusArgs): Promise<void> {
  const job = _resolve_job(args.job);
  const p = job.path;
  const n = args.n;
  const api = _job_api_base(job);
  const tree = `builds[number,result,timestamp,duration,building]{0,${n}}`;
  const data = await _request("GET", `${api}/api/json?tree=${tree}`);
  const builds: any[] = data?.builds ?? [];
  if (builds.length === 0) {
    console.log(`${p}: no builds yet.`);
    return;
  }
  console.log(`${p}:`);
  for (const b of builds) {
    console.log("  " + _format_build(b));
  }
}

export function _parse_params(items: string[]): Record<string, string> {
  const params: Record<string, string> = {};
  for (const item of items) {
    if (!item.includes("=")) {
      throw new JenkinsError(`Bad parameter '${item}'; expected KEY=VALUE.`);
    }
    const idx = item.indexOf("=");
    const key = item.slice(0, idx);
    const value = item.slice(idx + 1);
    params[key] = value;
  }
  return params;
}

// Test hook: allow tests to stub sleep.
export const _sleep: { fn: (ms: number) => Promise<void> } = {
  fn: (ms: number) => new Promise((res) => setTimeout(res, ms)),
};

/**
 * Best-effort: resolve a queue item to its build number.
 *
 * A queued item gets an `executable.number` once Jenkins starts running it.
 * During the quiet period / while waiting for an executor there is no number
 * yet, so we poll a bounded number of times and give up (returning null)
 * rather than blocking indefinitely on a backed-up queue.
 */
export async function _poll_queue_for_build(
  queue_url: string,
  attempts: number = 12,
  delay: number = 1.0,
): Promise<number | null> {
  const api = `${queue_url.replace(/\/+$/, "")}/api/json`;
  for (let i = 0; i < attempts; i++) {
    const data = await _request("GET", api);
    const executable = data?.executable ?? {};
    const number = executable?.number;
    if (number !== undefined && number !== null) {
      return number;
    }
    if (i < attempts - 1) {
      await _sleep.fn(delay * 1000);
    }
  }
  return null;
}

export interface TriggerArgs {
  job: string;
  param: string[] | null;
  wait: boolean;
}

export async function cmd_trigger(args: TriggerArgs): Promise<void> {
  const job = _resolve_job(args.job);
  const p = job.path;
  const api = _job_api_base(job);
  const headers: Record<string, string> = {};
  const crumb = await _get_crumb();
  if (crumb) {
    headers[crumb[0]] = crumb[1];
  }

  let location: string | null;
  if (args.param && args.param.length > 0) {
    const params = _parse_params(args.param);
    const search = new URLSearchParams();
    for (const [k, v] of Object.entries(params)) {
      search.append(k, v);
    }
    const body = new TextEncoder().encode(search.toString());
    headers["Content-Type"] = "application/x-www-form-urlencoded";
    const endpoint = `${api}/buildWithParameters`;
    location = await _post_for_location(endpoint, { data: body, headers });
  } else {
    const endpoint = `${api}/build`;
    location = await _post_for_location(endpoint, { headers });
  }

  console.log(`Triggered ${p}.`);
  if (location) {
    console.log(`Queued: ${location}`);
    if (args.wait) {
      const number = await _poll_queue_for_build(location);
      if (number !== null) {
        console.log(`Build #${number} started.`);
      } else {
        console.log(`Build not started yet (still queued). Check with: status ${p}`);
      }
    } else {
      console.log(`Watch progress with: status ${p}`);
    }
  } else {
    console.log(`Watch progress with: status ${p}`);
  }
}

export function _tail(text: string, n: number): string {
  if (n <= 0) return "";
  const lines = text.split("\n");
  // Match Python's str.splitlines: a trailing newline does not add an empty line.
  if (lines.length > 0 && lines[lines.length - 1] === "") {
    lines.pop();
  }
  return lines.slice(Math.max(0, lines.length - n)).join("\n");
}

export interface LogArgs {
  job: string;
  build: number | null;
  tail: number | null;
}

export async function cmd_log(args: LogArgs): Promise<void> {
  const job = _resolve_job(args.job);
  const api = _job_api_base(job);
  const selector = args.build !== null && args.build !== undefined ? String(args.build) : "lastCompletedBuild";
  const endpoint = `${api}/${selector}/consoleText`;
  let text: string = await _request("GET", endpoint, { parse_json: false });
  if (args.tail !== null && args.tail !== undefined) {
    text = _tail(text, args.tail);
  }
  console.log(text);
}

// ---------- CLI dispatcher (mimics argparse behavior) ----------

const HELP_TEXT = `usage: jenkins_api.ts [-h] {list,status,trigger,log} ...

Jenkins helper

positional arguments:
  {list,status,trigger,log}
    list                list all jobs (recurses folders), cache them
    status              recent build history for a job
    trigger             trigger ONE build for ONE job (params go in the request body)
    log                 fetch console output for a build

options:
  -h, --help            show this help message and exit
`;

const LIST_HELP = `usage: jenkins_api.ts list [-h] [--refresh]

options:
  -h, --help  show this help message and exit
  --refresh   bypass cache and re-fetch live
`;

const STATUS_HELP = `usage: jenkins_api.ts status [-h] [-n N] job

positional arguments:
  job         full job path, e.g. team-a/service/deploy

options:
  -h, --help  show this help message and exit
  -n N        number of builds (default 10)
`;

const TRIGGER_HELP = `usage: jenkins_api.ts trigger [-h] [-p KEY=VALUE] [--wait] job

positional arguments:
  job                   full job path, e.g. team-a/service/deploy

options:
  -h, --help            show this help message and exit
  -p KEY=VALUE, --param KEY=VALUE
                        build parameter, repeatable; sent as form body, never in the URL
  --wait                poll the queue item until the build number is assigned (bounded)
`;

const LOG_HELP = `usage: jenkins_api.ts log [-h] [--build BUILD] [--tail TAIL] job

positional arguments:
  job            full job path, e.g. team-a/service/deploy

options:
  -h, --help     show this help message and exit
  --build BUILD  build number (default: last completed build)
  --tail TAIL    print only the last N lines
`;

function _die(msg: string): never {
  process.stderr.write(`${msg}\n`);
  process.exit(2);
}

function _parseInt(name: string, s: string): number {
  if (!/^[+-]?\d+$/.test(s)) {
    _die(`argument ${name}: invalid int value: '${s}'`);
  }
  return Number(s);
}

export async function main(argv: string[]): Promise<number> {
  if (argv.length === 0 || argv[0] === "-h" || argv[0] === "--help") {
    process.stdout.write(HELP_TEXT);
    return 0;
  }
  const cmd = argv[0];
  const rest = argv.slice(1);

  try {
    if (cmd === "list") {
      let refresh = false;
      for (const a of rest) {
        if (a === "-h" || a === "--help") {
          process.stdout.write(LIST_HELP);
          return 0;
        } else if (a === "--refresh") {
          refresh = true;
        } else {
          _die(`list: unrecognized argument: ${a}`);
        }
      }
      await cmd_list({ refresh });
    } else if (cmd === "status") {
      let job: string | null = null;
      let n = DEFAULT_HISTORY_LIMIT;
      for (let i = 0; i < rest.length; i++) {
        const a = rest[i];
        if (a === "-h" || a === "--help") {
          process.stdout.write(STATUS_HELP);
          return 0;
        } else if (a === "-n") {
          n = _parseInt("-n", rest[++i]);
        } else if (a.startsWith("-n=")) {
          n = _parseInt("-n", a.slice(3));
        } else if (!a.startsWith("-")) {
          if (job !== null) _die(`status: unexpected positional: ${a}`);
          job = a;
        } else {
          _die(`status: unrecognized argument: ${a}`);
        }
      }
      if (job === null) _die("status: the following arguments are required: job");
      await cmd_status({ job: job!, n });
    } else if (cmd === "trigger") {
      let job: string | null = null;
      const params: string[] = [];
      let wait = false;
      for (let i = 0; i < rest.length; i++) {
        const a = rest[i];
        if (a === "-h" || a === "--help") {
          process.stdout.write(TRIGGER_HELP);
          return 0;
        } else if (a === "-p" || a === "--param") {
          params.push(rest[++i]);
        } else if (a.startsWith("-p=")) {
          params.push(a.slice(3));
        } else if (a.startsWith("--param=")) {
          params.push(a.slice("--param=".length));
        } else if (a === "--wait") {
          wait = true;
        } else if (!a.startsWith("-")) {
          if (job !== null) _die(`trigger: unexpected positional: ${a}`);
          job = a;
        } else {
          _die(`trigger: unrecognized argument: ${a}`);
        }
      }
      if (job === null) _die("trigger: the following arguments are required: job");
      await cmd_trigger({ job: job!, param: params.length ? params : null, wait });
    } else if (cmd === "log") {
      let job: string | null = null;
      let build: number | null = null;
      let tail: number | null = null;
      for (let i = 0; i < rest.length; i++) {
        const a = rest[i];
        if (a === "-h" || a === "--help") {
          process.stdout.write(LOG_HELP);
          return 0;
        } else if (a === "--build") {
          build = _parseInt("--build", rest[++i]);
        } else if (a.startsWith("--build=")) {
          build = _parseInt("--build", a.slice("--build=".length));
        } else if (a === "--tail") {
          tail = _parseInt("--tail", rest[++i]);
        } else if (a.startsWith("--tail=")) {
          tail = _parseInt("--tail", a.slice("--tail=".length));
        } else if (!a.startsWith("-")) {
          if (job !== null) _die(`log: unexpected positional: ${a}`);
          job = a;
        } else {
          _die(`log: unrecognized argument: ${a}`);
        }
      }
      if (job === null) _die("log: the following arguments are required: job");
      await cmd_log({ job: job!, build, tail });
    } else {
      _die(`argument cmd: invalid choice: '${cmd}' (choose from 'list', 'status', 'trigger', 'log')`);
    }
  } catch (e: any) {
    if (e instanceof JenkinsError) {
      process.stderr.write(`error: ${e.message}\n`);
      return 1;
    }
    throw e;
  }
  return 0;
}

// Entry point: only run when invoked as a script, not when imported by tests.
if (import.meta.main) {
  const code = await main(process.argv.slice(2));
  process.exit(code);
}
