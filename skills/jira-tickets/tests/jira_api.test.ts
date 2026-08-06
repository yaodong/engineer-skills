// Tests for jira_api.ts mention support and cache behavior.
// Run with: bun test

import { test, expect, describe, beforeEach, afterEach } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as jira_api from "../jira_api";

interface Capture { stdout: string; stderr: string; restore: () => void }

function captureIO(): Capture {
  const cap = { stdout: "", stderr: "", restore: () => {} };
  const origLog = console.log;
  const origErrWrite = process.stderr.write.bind(process.stderr);
  console.log = (...parts: any[]) => {
    cap.stdout += parts.map((p) => (typeof p === "string" ? p : String(p))).join(" ") + "\n";
  };
  (process.stderr.write as any) = (chunk: any) => {
    cap.stderr += typeof chunk === "string" ? chunk : chunk.toString();
    return true;
  };
  cap.restore = () => {
    console.log = origLog;
    process.stderr.write = origErrWrite;
  };
  return cap;
}

let origDeps: typeof jira_api.deps;
let origCachePath: string;
let tmpDir: string | null = null;

beforeEach(() => {
  origDeps = { ...jira_api.deps };
  origCachePath = jira_api.CACHE_PATH;
});

afterEach(() => {
  Object.assign(jira_api.deps, origDeps);
  jira_api._set_cache_path(origCachePath);
  if (tmpDir) {
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {}
    tmpDir = null;
  }
});

function useTmpCache(): string {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "jira-test-"));
  const p = path.join(tmpDir, "cache.toml");
  jira_api._set_cache_path(p);
  return p;
}

// ---- tests ----

describe("MarkdownMentionToAdfTest", () => {
  test("mention_alone_in_paragraph", () => {
    const adf = jira_api.markdown_to_adf("@[Alice](alice@example.com)");
    const para = adf.content[0];
    expect(para.type).toBe("paragraph");
    expect(para.content).toEqual([
      { type: "mention", attrs: { id: "alice@example.com", text: "@Alice" } },
    ]);
  });

  test("mention_inline_with_text", () => {
    const adf = jira_api.markdown_to_adf("Hey @[Alice](alice@example.com), can you take a look?");
    const para = adf.content[0];
    expect(para.type).toBe("paragraph");
    expect(para.content.map((n: any) => n.type)).toEqual(["text", "mention", "text"]);
    expect(para.content[0].text).toBe("Hey ");
    expect(para.content[1]).toEqual({
      type: "mention",
      attrs: { id: "alice@example.com", text: "@Alice" },
    });
    expect(para.content[2].text).toBe(", can you take a look?");
  });

  test("mention_with_resolver_substitutes_account_id", () => {
    const resolver = (identifier: string) => {
      expect(identifier).toBe("alice@example.com");
      return "557058:abc-123";
    };
    const adf = jira_api.markdown_to_adf("@[Alice](alice@example.com)", resolver);
    const para = adf.content[0];
    expect(para.content[0]).toEqual({
      type: "mention",
      attrs: { id: "557058:abc-123", text: "@Alice" },
    });
  });

  test("mention_with_account_id_passes_through", () => {
    const adf = jira_api.markdown_to_adf("@[Alice](557058:abc-123)");
    const para = adf.content[0];
    expect(para.content[0].attrs.id).toBe("557058:abc-123");
  });

  test("link_still_works", () => {
    const adf = jira_api.markdown_to_adf("see [docs](https://x.example)");
    const para = adf.content[0];
    const link_node = para.content[1];
    expect(link_node.type).toBe("text");
    expect(link_node.text).toBe("docs");
    expect(link_node.marks).toEqual([{ type: "link", attrs: { href: "https://x.example" } }]);
  });
});

describe("AdfMentionToMarkdownTest", () => {
  test("mention_round_trip", () => {
    const adf = {
      type: "doc",
      version: 1,
      content: [
        {
          type: "paragraph",
          content: [
            { type: "text", text: "Hi " },
            { type: "mention", attrs: { id: "557058:abc-123", text: "@Alice" } },
            { type: "text", text: "!" },
          ],
        },
      ],
    };
    expect(jira_api.adf_to_markdown(adf)).toBe("Hi @[Alice](557058:abc-123)!");
  });

  test("mention_round_trip_through_markdown_to_adf", () => {
    const original_md = "ping @[Bob](557058:xyz-9) please";
    const adf = jira_api.markdown_to_adf(original_md);
    expect(jira_api.adf_to_markdown(adf)).toBe(original_md);
  });
});

describe("ResolveAccountIdTest", () => {
  beforeEach(() => {
    useTmpCache();
  });

  test("passes_through_account_id", async () => {
    let called = false;
    jira_api.deps._request = async () => {
      called = true;
      return {};
    };
    const result = await jira_api._resolve_account_id("557058:abc-123");
    expect(result).toBe("557058:abc-123");
    expect(called).toBe(false);
  });

  test("resolves_email_via_user_search", async () => {
    const calls: [string, string][] = [];
    jira_api.deps._request = async (m: string, p: string) => {
      calls.push([m, p]);
      return [
        {
          accountId: "557058:abc-123",
          displayName: "Alice",
          emailAddress: "alice@example.com",
        },
      ];
    };
    const result = await jira_api._resolve_account_id("alice@example.com");
    expect(result).toBe("557058:abc-123");
    expect(calls.length).toBe(1);
    expect(calls[0][0]).toBe("GET");
    expect(calls[0][1]).toContain("/rest/api/3/user/search");
    expect(calls[0][1]).toContain("alice%40example.com");
  });

  test("caches_email_to_account_id", async () => {
    let n = 0;
    jira_api.deps._request = async () => {
      n++;
      return [{ accountId: "557058:abc-123", displayName: "Alice" }];
    };
    await jira_api._resolve_account_id("alice@example.com");
    expect(n).toBe(1);
    await jira_api._resolve_account_id("alice@example.com");
    expect(n).toBe(1);

    const cache = jira_api._load_cache();
    expect(cache.account_ids["alice@example.com"]).toBe("557058:abc-123");
  });

  test("zero_matches_raises", async () => {
    jira_api.deps._request = async () => [];
    let err: any = null;
    try {
      await jira_api._resolve_account_id("nobody@example.com");
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(jira_api.JiraError);
    expect(err.message).toContain("nobody@example.com");
  });

  test("multiple_matches_raises", async () => {
    jira_api.deps._request = async () => [
      { accountId: "id-1", displayName: "Alice One" },
      { accountId: "id-2", displayName: "Alice Two" },
    ];
    let err: any = null;
    try {
      await jira_api._resolve_account_id("alice@example.com");
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(jira_api.JiraError);
    expect(err.message).toContain("Alice One");
    expect(err.message).toContain("Alice Two");
  });

  test("resolve_also_caches_display_name", async () => {
    jira_api.deps._request = async () => [
      {
        accountId: "557058:abc-123",
        displayName: "Alice",
        emailAddress: "alice@example.com",
      },
    ];
    await jira_api._resolve_account_id("alice@example.com");
    const cache = jira_api._load_cache();
    expect(cache.user_names["557058:abc-123"]).toBe("Alice");
  });
});

describe("CacheUserTest", () => {
  beforeEach(() => {
    useTmpCache();
  });

  test("records_id_name_and_email", () => {
    const cache = jira_api._load_cache();
    jira_api._cache_user(cache, {
      accountId: "557058:abc-123",
      displayName: "Alice",
      emailAddress: "alice@example.com",
    });
    expect(cache.user_names["557058:abc-123"]).toBe("Alice");
    expect(cache.account_ids["alice@example.com"]).toBe("557058:abc-123");
  });

  test("email_hidden_still_records_name", () => {
    const cache = jira_api._load_cache();
    jira_api._cache_user(cache, {
      accountId: "557058:111-222",
      displayName: "Sam Rivers",
    });
    expect(cache.user_names["557058:111-222"]).toBe("Sam Rivers");
    expect("" in cache.account_ids).toBe(false);
    expect(Object.values(cache.account_ids)).toEqual([]);
  });

  test("ignores_object_without_account_id", () => {
    const cache = jira_api._load_cache();
    jira_api._cache_user(cache, { displayName: "Nobody" });
    expect(cache.user_names).toEqual({});
    expect(cache.account_ids).toEqual({});
  });

  test("ignores_none", () => {
    const cache = jira_api._load_cache();
    jira_api._cache_user(cache, null);
    expect(cache.user_names).toEqual({});
  });
});

describe("ViewCachesUsersTest", () => {
  beforeEach(() => {
    useTmpCache();
  });

  test("view_caches_reporter_assignee_and_comment_authors", async () => {
    const issue = {
      key: "ABC-1",
      fields: {
        summary: "x",
        assignee: {
          accountId: "id-assignee",
          displayName: "Assignee Person",
          emailAddress: "assignee@example.com",
        },
        reporter: { accountId: "id-reporter", displayName: "Reporter Person" },
        creator: { accountId: "id-creator", displayName: "Creator Person" },
        comment: {
          comments: [
            {
              author: { accountId: "id-author", displayName: "Comment Author" },
              created: "2024",
              body: { type: "doc", content: [] },
            },
          ],
        },
      },
    };
    jira_api.deps._request = async () => issue;
    jira_api.deps._site_url = () => "https://x.atlassian.net";
    const args = { key: "ABC-1", comments: true };
    const cap = captureIO();
    try {
      await jira_api.cmd_view(args);
    } finally {
      cap.restore();
    }
    const cache = jira_api._load_cache();
    expect(cache.user_names["id-reporter"]).toBe("Reporter Person");
    expect(cache.user_names["id-creator"]).toBe("Creator Person");
    expect(cache.user_names["id-author"]).toBe("Comment Author");
    expect(cache.account_ids["assignee@example.com"]).toBe("id-assignee");
  });
});

describe("BodyInputSafetyTest", () => {
  test("edit_preserves_leading_markdown_heading", () => {
    // EDITOR=true is a no-op that exits 0, so the file is unchanged.
    const origEditor = process.env.EDITOR;
    process.env.EDITOR = "true";
    try {
      const result = jira_api._edit_in_editor("# Heading\n\nbody\n");
      expect(result).toBe("# Heading\n\nbody\n");
    } finally {
      if (origEditor === undefined) delete process.env.EDITOR;
      else process.env.EDITOR = origEditor;
    }
  });

  test("empty_inline_data_still_conflicts_with_file_input", () => {
    const args = { data: "", file: "body.md", edit: false };
    expect(() => jira_api._resolve_body(args)).toThrow(jira_api.JiraError);
  });
});
