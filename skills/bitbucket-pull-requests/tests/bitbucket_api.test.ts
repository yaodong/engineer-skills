// Tests for bitbucket_api.ts helper behavior.
// Run with: bun test

import { test, expect, describe, beforeEach, afterEach } from "bun:test";
import * as bitbucket_api from "../bitbucket_api";

// ---- test helpers ----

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

let origDeps: typeof bitbucket_api.deps;

beforeEach(() => {
  origDeps = { ...bitbucket_api.deps };
});

afterEach(() => {
  Object.assign(bitbucket_api.deps, origDeps);
});

// ---- tests ----

describe("RemoteParsingTest", () => {
  test("parses_https_remote", () => {
    expect(bitbucket_api._parse_workspace_repo("https://bitbucket.org/acme/widgets.git")).toEqual([
      "acme",
      "widgets",
    ]);
  });

  test("parses_ssh_remote", () => {
    expect(bitbucket_api._parse_workspace_repo("git@bitbucket.org:acme/widgets.git")).toEqual([
      "acme",
      "widgets",
    ]);
  });
});

describe("RepoCoordsOverrideTest", () => {
  test("workspace_override_preserves_repo_from_origin", () => {
    bitbucket_api.deps._git = () => "https://bitbucket.org/origin-ws/origin-repo.git";
    expect(bitbucket_api.repo_coords("override-ws", null)).toEqual(["override-ws", "origin-repo"]);
  });

  test("repo_override_preserves_workspace_from_origin", () => {
    bitbucket_api.deps._git = () => "https://bitbucket.org/origin-ws/origin-repo.git";
    expect(bitbucket_api.repo_coords(null, "override-repo")).toEqual(["origin-ws", "override-repo"]);
  });
});

describe("BodyInputTest", () => {
  test("required_body_rejects_empty_editor_result", () => {
    const args = { edit: true, description: null, description_file: null };
    bitbucket_api.deps._edit_in_editor = () => "";
    expect(() => bitbucket_api._resolve_body(args)).toThrow(bitbucket_api.BitbucketError);
  });

  test("create_allows_empty_body_when_not_required", () => {
    const args = { edit: false, description: null, description_file: null };
    expect(bitbucket_api._resolve_body(args, { require: false })).toBe("");
  });
});

describe("ListPullRequestsTest", () => {
  test("reviewer_me_filter_uses_authenticated_user_uuid", async () => {
    const calls: [string, string][] = [];
    bitbucket_api.deps._request = async (method: string, p: string) => {
      calls.push([method, p]);
      if (p === "/user") return { uuid: "{user-uuid}" };
      expect(p).toContain("reviewers.uuid%3D%22%7Buser-uuid%7D%22");
      return { size: 0, values: [] };
    };
    const args = {
      workspace: "acme",
      repo: "widgets",
      state: "OPEN",
      sort: "-updated_on",
      branch: null,
      author: null,
      reviewer: "me",
      match: "all",
      limit: 25,
    };
    const cap = captureIO();
    try {
      await bitbucket_api.cmd_list(args);
    } finally {
      cap.restore();
    }
    expect(calls[0]).toEqual(["GET", "/user"]);
    expect(calls[1][0]).toBe("GET");
  });
});

describe("ListQueryConstructionTest", () => {
  function baseArgs(overrides: any = {}) {
    return {
      state: "OPEN",
      sort: "-updated_on",
      branch: null,
      author: null,
      reviewer: null,
      match: "all",
      limit: 10,
      ...overrides,
    };
  }

  test("validate_list_args_rejects_zero_limit", () => {
    expect(() => bitbucket_api._validate_list_args(baseArgs({ limit: 0 }))).toThrow(
      /--limit must be greater than 0/
    );
  });

  test("validate_list_args_rejects_unknown_sort_field", () => {
    expect(() => bitbucket_api._validate_list_args(baseArgs({ sort: "-closed_on" }))).toThrow(
      /Unsupported --sort field/
    );
  });

  test("builds_state_branch_and_sort_params", async () => {
    const params = await bitbucket_api._build_list_query_params(
      baseArgs({ branch: "feature/widget", sort: "-created_on" })
    );
    expect(params).toEqual([
      ["q", 'state="OPEN" AND source.branch.name="feature/widget"'],
      ["sort", "-created_on"],
    ]);
  });

  test("state_all_omits_q_when_no_other_filters", async () => {
    const params = await bitbucket_api._build_list_query_params(baseArgs({ state: "ALL" }));
    expect(params).toEqual([["sort", "-updated_on"]]);
  });

  test("builds_author_or_reviewer_params", async () => {
    const params = await bitbucket_api._build_list_query_params(
      baseArgs({ author: "{author-uuid}", reviewer: "reviewer-user", match: "any" })
    );
    expect(params).toEqual([
      [
        "q",
        'state="OPEN" AND (author.uuid="{author-uuid}" OR reviewers.username="reviewer-user")',
      ],
      ["sort", "-updated_on"],
    ]);
  });
});

describe("ListSortAndStateTest", () => {
  async function run(overrides: any = {}) {
    const captured: string[] = [];
    bitbucket_api.deps._request = async (_m: string, p: string) => {
      captured.push(p);
      return { size: 0, values: [] };
    };
    const args = {
      workspace: "acme",
      repo: "widgets",
      state: "OPEN",
      sort: "-updated_on",
      branch: null,
      author: null,
      reviewer: null,
      match: "all",
      limit: 10,
      ...overrides,
    };
    const cap = captureIO();
    try {
      await bitbucket_api.cmd_list(args);
    } finally {
      cap.restore();
    }
    return captured[0];
  }

  test("default_sort_applied", async () => {
    const p = await run();
    expect(p).toContain("sort=-updated_on");
  });

  test("state_all_omits_state_clause", async () => {
    const p = await run({ state: "ALL" });
    expect(p).not.toContain("state%3D");
    expect(p).not.toContain("q=");
  });

  test("open_state_keeps_state_clause", async () => {
    const p = await run({ state: "OPEN" });
    expect(p).toContain("state%3D%22OPEN%22");
  });
});

describe("ListPaginationAndOutputTest", () => {
  function baseArgs(overrides: any = {}) {
    return {
      workspace: "acme",
      repo: "widgets",
      state: "OPEN",
      sort: "-updated_on",
      branch: null,
      author: null,
      reviewer: null,
      match: "all",
      limit: 10,
      json: false,
      ...overrides,
    };
  }

  function pr(pr_id: number, title: string) {
    return {
      id: pr_id,
      state: "OPEN",
      title,
      source: { branch: { name: `feature/${pr_id}` } },
      destination: { branch: { name: "main" } },
      author: { display_name: "Ada" },
      links: { html: { href: `https://bitbucket.org/acme/widgets/pull-requests/${pr_id}` } },
      updated_on: `2026-06-0${pr_id}T00:00:00+00:00`,
    };
  }

  test("text_output_dedupes_prs_across_pages", async () => {
    const pages = [
      { values: [pr(1, "First")], next: "https://api.bitbucket.org/page/2" },
      { values: [pr(1, "First duplicate"), pr(2, "Second")] },
    ];
    let n = 0;
    bitbucket_api.deps._request = async () => pages[n++];
    const cap = captureIO();
    try {
      await bitbucket_api.cmd_list(baseArgs());
    } finally {
      cap.restore();
    }
    const count = (cap.stdout.match(/#1\t/g) || []).length;
    expect(count).toBe(1);
    expect(cap.stdout).toContain("#2\tOPEN\tfeature/2 -> main\tSecond");
  });

  test("text_output_prints_hint_when_more_results_exist", async () => {
    const page = { values: [pr(1, "First")], next: "https://api.bitbucket.org/page/2" };
    bitbucket_api.deps._request = async () => page;
    const cap = captureIO();
    try {
      await bitbucket_api.cmd_list(baseArgs({ limit: 1 }));
    } finally {
      cap.restore();
    }
    expect(cap.stderr).toContain("more results available");
  });

  test("json_output_returns_summaries_and_has_more", async () => {
    const page = { values: [pr(1, "First")], next: "https://api.bitbucket.org/page/2" };
    bitbucket_api.deps._request = async () => page;
    const cap = captureIO();
    try {
      await bitbucket_api.cmd_list(baseArgs({ limit: 1, json: true }));
    } finally {
      cap.restore();
    }
    const payload = JSON.parse(cap.stdout);
    expect(payload.has_more).toBe(true);
    expect(payload.values).toEqual([
      {
        id: 1,
        state: "OPEN",
        title: "First",
        source: "feature/1",
        destination: "main",
        author: "Ada",
        url: "https://bitbucket.org/acme/widgets/pull-requests/1",
        updated_on: "2026-06-01T00:00:00+00:00",
      },
    ]);
  });
});

describe("RepoUrlParsingTest", () => {
  test("parses_browser_url_with_path", () => {
    expect(
      bitbucket_api._parse_workspace_repo("https://bitbucket.org/acme/widgets/pull-requests/123")
    ).toEqual(["acme", "widgets"]);
  });

  test("parses_plain_browser_url", () => {
    expect(bitbucket_api._parse_workspace_repo("https://bitbucket.org/acme/widgets")).toEqual([
      "acme",
      "widgets",
    ]);
  });
});

describe("CommentsTest", () => {
  function baseArgs(overrides: any = {}) {
    return {
      workspace: "acme",
      repo: "widgets",
      id: 42,
      limit: 100,
      json: true,
      ...overrides,
    };
  }

  function page() {
    return {
      size: 3,
      values: [
        {
          id: 1,
          user: { uuid: "{alice}", display_name: "Alice" },
          created_on: "2026-06-01T10:00:00Z",
          content: { raw: "Please fix the retry logic\nsecond line" },
        },
        {
          id: 2,
          user: { uuid: "{me}", display_name: "Me" },
          created_on: "2026-06-01T11:00:00Z",
          parent: { id: 1 },
          content: { raw: "Done" },
        },
        {
          id: 3,
          user: { uuid: "{bob}", display_name: "Bob" },
          created_on: "2026-06-01T12:00:00Z",
          inline: { path: "x.py", to: 10 },
          deleted: true,
          content: { raw: "(removed)" },
        },
      ],
    };
  }

  test("comments_endpoint_and_json_shape", async () => {
    const captured: [string, string][] = [];
    bitbucket_api.deps._request = async (m: string, p: string) => {
      captured.push([m, p]);
      return page();
    };
    const cap = captureIO();
    try {
      await bitbucket_api.cmd_comments(baseArgs());
    } finally {
      cap.restore();
    }
    expect(captured[0][0]).toBe("GET");
    expect(captured[0][1]).toContain("/repositories/acme/widgets/pullrequests/42/comments");
    const data = JSON.parse(cap.stdout);
    // deleted comment (#3) is dropped
    expect(data.map((c: any) => c.id)).toEqual([1, 2]);
    const [first, reply] = data;
    expect(first.author_uuid).toBe("{alice}");
    expect(first.author).toBe("Alice");
    expect(first.parent_id).toBeNull();
    expect(first.inline).toBe(false);
    expect(first.text).toBe("Please fix the retry logic\nsecond line");
    expect(reply.parent_id).toBe(1);
  });

  test("comments_text_output_format", async () => {
    bitbucket_api.deps._request = async () => page();
    const cap = captureIO();
    try {
      await bitbucket_api.cmd_comments(baseArgs({ json: false }));
    } finally {
      cap.restore();
    }
    const lines = cap.stdout.trimEnd().split("\n");
    expect(lines.length).toBe(2);
    expect(lines[0]).toBe("#1\tAlice\t2026-06-01T10:00:00Z\tPlease fix the retry logic");
    expect(lines[1]).toBe("  #2\tMe\t2026-06-01T11:00:00Z\tDone");
  });

  test("comments_respects_limit_across_pages", async () => {
    const pages = [
      {
        values: [
          {
            id: 1,
            user: { uuid: "{a}", display_name: "A" },
            created_on: "t",
            content: { raw: "one" },
          },
        ],
        next: "https://api.bitbucket.org/2.0/next-page",
      },
      {
        values: [
          {
            id: 2,
            user: { uuid: "{b}", display_name: "B" },
            created_on: "t",
            content: { raw: "two" },
          },
        ],
      },
    ];
    let n = 0;
    bitbucket_api.deps._request = async () => pages[n++];
    const cap = captureIO();
    try {
      await bitbucket_api.cmd_comments(baseArgs({ limit: 1 }));
    } finally {
      cap.restore();
    }
    const data = JSON.parse(cap.stdout);
    expect(data.map((c: any) => c.id)).toEqual([1]);
    expect(n).toBe(1);
  });
});

describe("CommitLookupTest", () => {
  test("fetches repository commit and prints json", async () => {
    const calls: [string, string][] = [];
    bitbucket_api.deps._request = async (method: string, path: string) => {
      calls.push([method, path]);
      return {
        hash: "5921af2b69cd",
        date: "2024-02-29T08:12:38+00:00",
        message: "Base image update",
      };
    };
    const cap = captureIO();
    try {
      await bitbucket_api.cmd_commit({
        workspace: "acme",
        repo: "widgets",
        hash: "5921af2b69cd",
        json: true,
      });
    } finally {
      cap.restore();
    }
    expect(calls).toEqual([
      ["GET", "/repositories/acme/widgets/commit/5921af2b69cd"],
    ]);
    expect(JSON.parse(cap.stdout)).toMatchObject({
      hash: "5921af2b69cd",
      date: "2024-02-29T08:12:38+00:00",
    });
  });
});
