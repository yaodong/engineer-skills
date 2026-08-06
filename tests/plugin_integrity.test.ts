// Packaging and Agent Skills spec guardrails.
// Run with: bun test

import { describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { homedir, userInfo } from "node:os";
import { basename, join, relative } from "node:path";

const ROOT = join(import.meta.dir, "..");
const SKILLS_ROOT = join(ROOT, "skills");
const PLUGIN_MANIFESTS = [
  ".claude-plugin/plugin.json",
  ".cursor-plugin/plugin.json",
  ".codex-plugin/plugin.json",
] as const;
const MARKETPLACE_PLUGINS = new Set(["engineer-skills", "superpowers"]);
const NAME_RE = /^[a-z0-9]+(-[a-z0-9]+)*$/;

type JsonObject = Record<string, unknown>;

function readJson(path: string): JsonObject {
  return JSON.parse(readFileSync(path, "utf8")) as JsonObject;
}

function authoredSkillFiles(): string[] {
  return readdirSync(SKILLS_ROOT)
    .filter((name) => name !== "superpowers")
    .map((name) => join(SKILLS_ROOT, name, "SKILL.md"))
    .filter((path) => existsSync(path))
    .sort();
}

function parseFrontmatter(skillMdPath: string): Record<string, string> {
  const text = readFileSync(skillMdPath, "utf8");
  const match = text.match(/^---\n([\s\S]*?)\n---\n/);
  if (!match) {
    throw new Error(`${skillMdPath} is missing YAML frontmatter`);
  }

  const fields: Record<string, string> = {};
  const lines = match[1].split("\n");
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const field = line.match(/^([A-Za-z0-9_-]+):\s*(.*)$/);
    if (!field) continue;

    const [, key, raw] = field;
    if (raw === ">" || raw === ">-" || raw === "|" || raw === "|-") {
      const folded: string[] = [];
      while (i + 1 < lines.length && /^\s+/.test(lines[i + 1])) {
        i += 1;
        folded.push(lines[i].trim());
      }
      fields[key] = folded.join(" ").trim();
      continue;
    }

    fields[key] = raw.replace(/^["']|["']$/g, "").trim();
  }
  return fields;
}

function marketplaceSource(plugin: JsonObject): string {
  const source = plugin.source;
  if (typeof source === "string") return source;
  if (source && typeof source === "object" && "url" in source) {
    return String((source as { url: unknown }).url);
  }
  throw new Error(`unsupported marketplace source: ${JSON.stringify(source)}`);
}

const SKILL_FILES = authoredSkillFiles();

describe("root plugin manifests", () => {
  test("mirror Superpowers-style platform manifests with skills at ./skills/", () => {
    const manifests = PLUGIN_MANIFESTS.map((relativeManifest) => {
      const path = join(ROOT, relativeManifest);
      expect(existsSync(path), `missing ${relativeManifest}`).toBe(true);
      const manifest = readJson(path);
      expect(manifest.name).toBe("engineer-skills");
      expect(manifest.skills).toBe("./skills/");
      return manifest;
    });

    const identityKeys = ["name", "description", "version", "author", "keywords"] as const;
    const expected = Object.fromEntries(
      identityKeys.map((key) => [key, manifests[0][key]]),
    );
    for (const manifest of manifests.slice(1)) {
      expect(
        Object.fromEntries(identityKeys.map((key) => [key, manifest[key]])),
      ).toEqual(expected);
    }
  });
});

describe("marketplaces", () => {
  const marketplacePaths = [
    ".claude-plugin/marketplace.json",
    ".cursor-plugin/marketplace.json",
    ".agents/plugins/marketplace.json",
  ];

  test("list only engineer-skills and superpowers", () => {
    for (const relativePath of marketplacePaths) {
      const marketplace = readJson(join(ROOT, relativePath));
      const plugins = marketplace.plugins as JsonObject[];
      expect(new Set(plugins.map((plugin) => String(plugin.name)))).toEqual(
        MARKETPLACE_PLUGINS,
      );

      const byName = Object.fromEntries(
        plugins.map((plugin) => [String(plugin.name), plugin]),
      );
      expect(marketplaceSource(byName["engineer-skills"])).toBe("./");
      expect(marketplaceSource(byName["superpowers"])).toBe(
        "./skills/superpowers",
      );

      if ("version" in byName["engineer-skills"]) {
        const rootManifest = readJson(join(ROOT, ".claude-plugin/plugin.json"));
        expect(byName["engineer-skills"].version).toBe(rootManifest.version);
      }
      if ("version" in byName["superpowers"]) {
        const spManifest = readJson(
          join(SKILLS_ROOT, "superpowers/.claude-plugin/plugin.json"),
        );
        expect(byName["superpowers"].version).toBe(spManifest.version);
      }
    }
  });
});

describe("authored skill layout", () => {
  test("skills are flat under skills/<skill>/SKILL.md", () => {
    expect(SKILL_FILES.length).toBeGreaterThan(0);
    for (const skill of SKILL_FILES) {
      const relativePath = relative(SKILLS_ROOT, skill);
      expect(relativePath.split("/")).toHaveLength(2);
      expect(relativePath.endsWith("/SKILL.md")).toBe(true);
      expect(existsSync(join(skill, "..", ".claude-plugin"))).toBe(false);
    }
  });

  test("no authored per-skill plugin manifests remain", () => {
    const leftover: string[] = [];
    for (const entry of readdirSync(SKILLS_ROOT)) {
      if (entry === "superpowers") continue;
      const skillDir = join(SKILLS_ROOT, entry);
      if (!statSync(skillDir).isDirectory()) continue;
      for (const child of readdirSync(skillDir)) {
        if (child.endsWith("-plugin")) {
          leftover.push(join(skillDir, child, "plugin.json"));
        }
      }
    }
    expect(leftover.filter((path) => existsSync(path))).toEqual([]);
  });

  test("google-docs metadata stays write-capable", () => {
    const skill = readFileSync(join(SKILLS_ROOT, "google-docs/SKILL.md"), "utf8").toLowerCase();
    const rootReadme = readFileSync(join(ROOT, "README.md"), "utf8").toLowerCase();
    const marketplace = readJson(join(ROOT, ".claude-plugin/marketplace.json"));
    const rootEntry = (marketplace.plugins as JsonObject[]).find(
      (plugin) => plugin.name === "engineer-skills",
    );
    expect(rootEntry).toBeDefined();
    const description = String(rootEntry!.description).toLowerCase();

    expect(skill).toContain("create/edit");
    expect(rootReadme).toContain("create/edit");
    expect(description).toContain("create/edit");
    expect(description).not.toContain("read-only");
  });

  test("confluence skill describes the implemented TypeScript tool", () => {
    const skill = readFileSync(
      join(SKILLS_ROOT, "confluence-pages/SKILL.md"),
      "utf8",
    );
    expect(skill).not.toContain("scaffolding only");
    expect(skill).not.toContain("haven't been written yet");
    expect(skill).toContain("bundles `confluence_api.ts`");
  });
});

describe("Agent Skills frontmatter", () => {
  test("discovers authored SKILL.md files", () => {
    expect(SKILL_FILES.length).toBeGreaterThan(0);
  });

  test("name is valid and matches the directory", () => {
    for (const skill of SKILL_FILES) {
      const fields = parseFrontmatter(skill);
      const name = fields.name;
      expect(typeof name).toBe("string");
      expect(name.length).toBeGreaterThan(0);
      expect(name.length).toBeLessThanOrEqual(64);
      expect(name).toMatch(NAME_RE);
      expect(name).toBe(skill.split("/").at(-2));
    }
  });

  test("description is present and within length", () => {
    for (const skill of SKILL_FILES) {
      const description = parseFrontmatter(skill).description;
      expect(typeof description).toBe("string");
      expect(description.trim().length).toBeGreaterThan(0);
      expect(description.length).toBeLessThanOrEqual(1024);
    }
  });

  test("body stays within progressive-disclosure budget", () => {
    for (const skill of SKILL_FILES) {
      const text = readFileSync(skill, "utf8");
      const body = text.split("\n---\n").slice(1).join("\n---\n");
      expect(body.split("\n").length).toBeLessThanOrEqual(500);
    }
  });
});

const TEXT_EXTENSIONS = new Set([
  ".md",
  ".ts",
  ".json",
  ".toml",
  ".yml",
  ".yaml",
  ".txt",
  ".sh",
]);

// Allowlists, never denylists: a denylist of real employer/product names would
// have to spell those names out here, which is the leak it claims to prevent.
// Anything not on these lists fails and has to be justified by a human.
const ALLOWED_EMAIL_DOMAINS = new Set([
  "example.com",
  "example.net",
  "example.org",
  "yourcompany.com",
  "bitbucket.org",
  "github.com",
]);
const ALLOWED_ATLASSIAN_SUBDOMAINS = new Set(["yourcompany", "example", "x"]);

const EMAIL_RE = /[A-Za-z0-9._%+-]+@([A-Za-z0-9.-]+\.[A-Za-z]{2,})/g;
const ATLASSIAN_HOST_RE = /\b([A-Za-z0-9-]+)\.atlassian\.net\b/g;

// Derived from the running machine so no real username is ever committed here.
const LOCAL_IDENTIFIERS = [userInfo().username, basename(homedir())].filter(
  (value, index, all) => value.length >= 3 && all.indexOf(value) === index,
);

const SECRET_SHAPES: Array<{ name: string; re: RegExp }> = [
  { name: "absolute macOS/Linux home path", re: /\/Users\/|\/home\// },
  { name: "live-looking Atlassian API token", re: /ATATT(?!3x\.\.\.)[\w-]{8,}/ },
  { name: "live-looking GitHub token", re: /\bghp_[A-Za-z0-9]{20,}\b/ },
  { name: "live-looking OpenAI key", re: /\bsk-[A-Za-z0-9]{20,}\b/ },
  { name: "PEM private key block", re: /-----BEGIN [A-Z ]*PRIVATE KEY-----/ },
];

// A manifest's author/owner email is published identity, not a leak, so blank it
// out rather than allowlisting a whole public mail provider for the entire repo.
const IDENTITY_FIELDS = new Set(["author", "owner"]);

function collectAuthorEmails(node: unknown, found: string[] = []): string[] {
  if (Array.isArray(node)) {
    for (const item of node) collectAuthorEmails(item, found);
  } else if (node && typeof node === "object") {
    for (const [key, value] of Object.entries(node)) {
      if (IDENTITY_FIELDS.has(key) && value && typeof value === "object") {
        const email = (value as JsonObject).email;
        if (typeof email === "string") found.push(email);
      }
      collectAuthorEmails(value, found);
    }
  }
  return found;
}

function scannableText(path: string): string {
  const raw = readFileSync(path, "utf8");
  if (!path.endsWith(".json")) return raw;
  try {
    return collectAuthorEmails(JSON.parse(raw)).reduce(
      (text, email) => text.split(email).join("<author-email>"),
      raw,
    );
  } catch {
    return raw;
  }
}

function walkAuthoredTextFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    if (entry === "superpowers" || entry === ".git" || entry === "node_modules") {
      continue;
    }
    const full = join(dir, entry);
    const st = statSync(full);
    if (st.isDirectory()) {
      out.push(...walkAuthoredTextFiles(full));
      continue;
    }
    const ext = entry.includes(".") ? `.${entry.split(".").pop()}` : "";
    if (TEXT_EXTENSIONS.has(ext) || entry === "LICENSE") {
      out.push(full);
    }
  }
  return out;
}

// Extra project-specific terms (employer, product, client names) belong in an
// untracked file or the environment, never in a committed source file.
function localDenyTerms(): string[] {
  const fromEnv = (process.env.SENSITIVE_TERMS ?? "").split(",");
  const denyFile = join(ROOT, "sensitive-terms.local");
  const fromFile = existsSync(denyFile)
    ? readFileSync(denyFile, "utf8").split("\n")
    : [];
  return [...fromEnv, ...fromFile]
    .map((term) => term.trim())
    .filter((term) => term.length > 0 && !term.startsWith("#"));
}

describe("sensitive-data scan", () => {
  test("no machine-local paths, usernames, or live-looking secrets", () => {
    const hits: string[] = [];
    for (const file of walkAuthoredTextFiles(ROOT)) {
      const text = scannableText(file);
      const rel = relative(ROOT, file);
      for (const { name, re } of SECRET_SHAPES) {
        if (re.test(text)) hits.push(`${rel}: ${name}`);
      }
      for (const identifier of LOCAL_IDENTIFIERS) {
        if (text.includes(identifier)) {
          hits.push(`${rel}: machine-local identifier`);
        }
      }
    }
    expect(hits).toEqual([]);
  });

  test("emails and Atlassian hosts use allowlisted placeholder domains", () => {
    const hits: string[] = [];
    for (const file of walkAuthoredTextFiles(ROOT)) {
      const text = scannableText(file);
      const rel = relative(ROOT, file);

      for (const [, domain] of text.matchAll(EMAIL_RE)) {
        if (!ALLOWED_EMAIL_DOMAINS.has(domain.toLowerCase())) {
          hits.push(`${rel}: unapproved email domain ${domain}`);
        }
      }
      for (const [, subdomain] of text.matchAll(ATLASSIAN_HOST_RE)) {
        if (!ALLOWED_ATLASSIAN_SUBDOMAINS.has(subdomain.toLowerCase())) {
          hits.push(`${rel}: unapproved Atlassian site ${subdomain}`);
        }
      }
    }
    expect(hits).toEqual([]);
  });

  test("honours untracked project-specific deny terms", () => {
    const terms = localDenyTerms();
    if (terms.length === 0) return;

    const hits: string[] = [];
    for (const file of walkAuthoredTextFiles(ROOT)) {
      const text = scannableText(file).toLowerCase();
      for (const term of terms) {
        if (text.includes(term.toLowerCase())) {
          hits.push(`${relative(ROOT, file)}: local deny term`);
        }
      }
    }
    expect(hits).toEqual([]);
  });
});
