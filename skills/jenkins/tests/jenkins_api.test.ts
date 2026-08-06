/**
 * Tests for jenkins_api.ts.
 *
 * Run with: bun test jenkins_api.test.ts
 */

import { test, expect, describe, beforeEach, afterEach, spyOn, mock } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import * as jenkins_api from "../jenkins_api.ts";

// Helper: replace process.env atomically for a block. We restore the exact
// original env in afterEach so tests do not leak state.
let savedEnv: NodeJS.ProcessEnv;

beforeEach(() => {
  savedEnv = { ...process.env };
});

afterEach(() => {
  // Restore env by clearing then re-assigning
  for (const k of Object.keys(process.env)) {
    delete process.env[k];
  }
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v !== undefined) process.env[k] = v;
  }
});

function setEnv(env: Record<string, string>): void {
  for (const k of Object.keys(process.env)) {
    delete process.env[k];
  }
  for (const [k, v] of Object.entries(env)) {
    process.env[k] = v;
  }
}

describe("AuthTest", () => {
  test("auth_header is Basic user:token", () => {
    setEnv({
      JENKINS_BASE_URL: "https://ci.example.com",
      JENKINS_USER: "alice",
      JENKINS_API_TOKEN: "tok123",
    });
    const header = jenkins_api._auth_header();
    const expected = "Basic " + Buffer.from("alice:tok123", "utf-8").toString("base64");
    expect(header).toBe(expected);
  });

  test("missing env raises JenkinsError", () => {
    setEnv({});
    expect(() => jenkins_api._auth_header()).toThrow(jenkins_api.JenkinsError);
  });

  test("base_url strips trailing slash", () => {
    setEnv({ JENKINS_BASE_URL: "https://ci.example.com/" });
    expect(jenkins_api._base_url()).toBe("https://ci.example.com");
  });
});

describe("CrumbTest", () => {
  test("crumb uses response field name", async () => {
    const crumb_json = { crumbRequestField: "My-Crumb", crumb: "abc123" };
    const spy = spyOn(jenkins_api, "_request").mockResolvedValue(crumb_json);
    try {
      const result = await jenkins_api._get_crumb();
      expect(result).not.toBeNull();
      const [name, value] = result!;
      expect(name).toBe("My-Crumb");
      expect(value).toBe("abc123");
    } finally {
      spy.mockRestore();
    }
  });

  test("crumb disabled returns null", async () => {
    const err = new jenkins_api.JenkinsError("GET ... -> 404 Not Found");
    const spy = spyOn(jenkins_api, "_request").mockRejectedValue(err);
    try {
      const result = await jenkins_api._get_crumb();
      expect(result).toBeNull();
    } finally {
      spy.mockRestore();
    }
  });
});

describe("PostForLocationTest", () => {
  const setJenkinsEnv = () => {
    setEnv({
      JENKINS_BASE_URL: "https://ci",
      JENKINS_USER: "u",
      JENKINS_API_TOKEN: "t",
    });
  };

  test("returns Location from 201", async () => {
    setJenkinsEnv();
    const originalFetch = globalThis.fetch;
    globalThis.fetch = mock(async () => {
      const h = new Headers();
      h.set("Location", "https://ci/queue/item/99/");
      return new Response(null, { status: 201, headers: h });
    }) as any;
    try {
      const loc = await jenkins_api._post_for_location("https://ci/job/a/build");
      expect(loc).toBe("https://ci/queue/item/99/");
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("returns Location from 302 without following", async () => {
    // Jenkins may answer with a 302. With redirect: "manual", Bun surfaces the
    // 3xx response directly and we read its Location header.
    setJenkinsEnv();
    const originalFetch = globalThis.fetch;
    globalThis.fetch = mock(async () => {
      const h = new Headers();
      h.set("Location", "https://ci/queue/item/77/");
      return new Response(null, { status: 302, headers: h });
    }) as any;
    try {
      const loc = await jenkins_api._post_for_location("https://ci/job/a/build");
      expect(loc).toBe("https://ci/queue/item/77/");
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});

describe("PathToApiTest", () => {
  test("simple path", () => {
    expect(jenkins_api._path_to_job_url("team-a/service/deploy")).toBe(
      "/job/team-a/job/service/job/deploy",
    );
  });

  test("single segment", () => {
    expect(jenkins_api._path_to_job_url("nightly")).toBe("/job/nightly");
  });

  test("percent-encodes each segment", () => {
    expect(jenkins_api._path_to_job_url("team a/my job")).toBe("/job/team%20a/job/my%20job");
  });

  test("strips leading/trailing slashes", () => {
    expect(jenkins_api._path_to_job_url("/team-a/deploy/")).toBe("/job/team-a/job/deploy");
  });
});

describe("IsFolderTest", () => {
  test("has nested jobs array", () => {
    expect(jenkins_api._is_folder({ jobs: [] })).toBe(true);
  });

  test("known folder class", () => {
    expect(jenkins_api._is_folder({ _class: "com.cloudbees.hudson.plugins.folder.Folder" })).toBe(
      true,
    );
  });

  test("class ending in Folder", () => {
    expect(jenkins_api._is_folder({ _class: "com.example.CustomFolder" })).toBe(true);
  });

  test("plain job is not folder", () => {
    expect(jenkins_api._is_folder({ _class: "hudson.model.FreeStyleProject" })).toBe(false);
  });
});

describe("FlattenJobsTest", () => {
  test("flattens nested tree without extra requests", async () => {
    const tree = {
      jobs: [
        {
          name: "team-a",
          url: "https://ci/job/team-a/",
          _class: "com.cloudbees.hudson.plugins.folder.Folder",
          jobs: [
            {
              name: "deploy",
              url: "https://ci/job/team-a/job/deploy/",
              _class: "hudson.model.FreeStyleProject",
            },
          ],
        },
        {
          name: "nightly",
          url: "https://ci/job/nightly/",
          _class: "hudson.model.FreeStyleProject",
        },
      ],
    };
    const spy = spyOn(jenkins_api, "_request").mockImplementation(async () => {
      throw new Error("unexpected fetch");
    });
    try {
      const jobs = await jenkins_api._flatten_jobs(tree);
      expect(jobs).toEqual([
        { path: "team-a/deploy", url: "https://ci/job/team-a/job/deploy/" },
        { path: "nightly", url: "https://ci/job/nightly/" },
      ]);
    } finally {
      spy.mockRestore();
    }
  });

  test("expands folder at depth boundary", async () => {
    const tree = {
      jobs: [
        {
          name: "infra",
          url: "https://ci/job/infra/",
          _class: "com.cloudbees.hudson.plugins.folder.Folder",
        },
      ],
    };
    const child = {
      jobs: [
        {
          name: "backup",
          url: "https://ci/job/infra/job/backup/",
          _class: "hudson.model.FreeStyleProject",
        },
      ],
    };
    const spy = spyOn(jenkins_api, "_request").mockResolvedValue(child);
    try {
      const jobs = await jenkins_api._flatten_jobs(tree);
      expect(spy).toHaveBeenCalledTimes(1);
      expect(jobs).toEqual([
        { path: "infra/backup", url: "https://ci/job/infra/job/backup/" },
      ]);
    } finally {
      spy.mockRestore();
    }
  });
});

describe("CacheTest", () => {
  let tmpPath: string;
  let originalCachePath: string;

  beforeEach(() => {
    originalCachePath = jenkins_api.CACHE_PATH;
    tmpPath = path.join(
      os.tmpdir(),
      `jenkins-test-${Date.now()}-${Math.random().toString(36).slice(2)}.toml`,
    );
    jenkins_api._setCachePath(tmpPath);
  });

  afterEach(() => {
    jenkins_api._setCachePath(originalCachePath);
    if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
  });

  test("round trip", () => {
    const jobs = [
      { path: "team-a/deploy", url: "https://ci/job/team-a/job/deploy/" },
      { path: "nightly", url: "https://ci/job/nightly/" },
    ];
    jenkins_api._save_cache("https://ci.example.com", jobs);
    const [base, loaded] = jenkins_api._load_cache();
    expect(base).toBe("https://ci.example.com");
    expect(loaded).toEqual(jobs);
  });

  test("special chars round trip", () => {
    const jobs = [{ path: "team a/my job", url: "https://ci/job/team%20a/job/my%20job/" }];
    jenkins_api._save_cache("https://ci.example.com", jobs);
    const [, loaded] = jenkins_api._load_cache();
    expect(loaded).toEqual(jobs);
  });

  test("missing cache returns empty", () => {
    if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    const [base, loaded] = jenkins_api._load_cache();
    expect(base).toBeNull();
    expect(loaded).toEqual([]);
  });

  test("cached_jobs_for returns null on base mismatch", () => {
    jenkins_api._save_cache("https://old.example.com", [{ path: "x", url: "u" }]);
    const spy = spyOn(jenkins_api, "_base_url").mockReturnValue("https://new.example.com");
    try {
      expect(jenkins_api._cached_jobs_for_current_base()).toBeNull();
    } finally {
      spy.mockRestore();
    }
  });

  test("cached_jobs_for returns jobs on base match", () => {
    const jobs = [{ path: "x", url: "u" }];
    jenkins_api._save_cache("https://ci.example.com", jobs);
    const spy = spyOn(jenkins_api, "_base_url").mockReturnValue("https://ci.example.com");
    try {
      expect(jenkins_api._cached_jobs_for_current_base()).toEqual(jobs);
    } finally {
      spy.mockRestore();
    }
  });
});

describe("ResolveJobTest", () => {
  test("resolves known path returns record", () => {
    const cached = [{ path: "team-a/deploy", url: "https://ci/job/team-a/job/deploy/" }];
    const spy = spyOn(jenkins_api, "_cached_jobs_for_current_base").mockReturnValue(cached);
    try {
      expect(jenkins_api._resolve_job("team-a/deploy")).toEqual(cached[0]);
    } finally {
      spy.mockRestore();
    }
  });

  test("unknown path raises with refresh hint", () => {
    const spy = spyOn(jenkins_api, "_cached_jobs_for_current_base").mockReturnValue([]);
    try {
      let thrown: any = null;
      try {
        jenkins_api._resolve_job("nope/missing");
      } catch (e) {
        thrown = e;
      }
      expect(thrown).toBeInstanceOf(jenkins_api.JenkinsError);
      expect(String(thrown.message)).toContain("list --refresh");
    } finally {
      spy.mockRestore();
    }
  });

  test("no cache raises with list hint", () => {
    const spy1 = spyOn(jenkins_api, "_cached_jobs_for_current_base").mockReturnValue(null);
    const spy2 = spyOn(jenkins_api, "_base_url").mockReturnValue("https://ci.example.com");
    try {
      let thrown: any = null;
      try {
        jenkins_api._resolve_job("anything");
      } catch (e) {
        thrown = e;
      }
      expect(thrown).toBeInstanceOf(jenkins_api.JenkinsError);
      expect(String(thrown.message)).toContain("list");
    } finally {
      spy1.mockRestore();
      spy2.mockRestore();
    }
  });
});

describe("JobApiBaseTest", () => {
  test("prefers cached url", () => {
    const job = { path: "a/b", url: "https://ci/job/a/job/b/" };
    expect(jenkins_api._job_api_base(job)).toBe("https://ci/job/a/job/b");
  });

  test("falls back to path when no url", () => {
    const spy = spyOn(jenkins_api, "_base_url").mockReturnValue("https://ci");
    try {
      expect(jenkins_api._job_api_base({ path: "a/b", url: "" })).toBe("https://ci/job/a/job/b");
    } finally {
      spy.mockRestore();
    }
  });
});

describe("StatusFormatTest", () => {
  test("format running build", () => {
    const row = jenkins_api._format_build({
      number: 42,
      result: null,
      building: true,
      timestamp: 1700000000000,
      duration: 0,
    });
    expect(row).toContain("#42");
    expect(row).toContain("RUNNING");
  });

  test("format finished build", () => {
    const row = jenkins_api._format_build({
      number: 41,
      result: "SUCCESS",
      building: false,
      timestamp: 1700000000000,
      duration: 5000,
    });
    expect(row).toContain("#41");
    expect(row).toContain("SUCCESS");
    expect(row).toContain("5s");
  });
});

describe("TriggerTest", () => {
  test("parse params", () => {
    expect(jenkins_api._parse_params(["BRANCH=main", "DEPLOY=true"])).toEqual({
      BRANCH: "main",
      DEPLOY: "true",
    });
  });

  test("parse params value with equals", () => {
    expect(jenkins_api._parse_params(["MSG=a=b=c"])).toEqual({ MSG: "a=b=c" });
  });

  test("parse params rejects bare token", () => {
    expect(() => jenkins_api._parse_params(["NOEQUALS"])).toThrow(jenkins_api.JenkinsError);
  });

  test("trigger no params posts to build", async () => {
    const captured: any = {};
    const resolveSpy = spyOn(jenkins_api, "_resolve_job").mockReturnValue({
      path: "a/b",
      url: "https://ci/job/a/job/b/",
    });
    const crumbSpy = spyOn(jenkins_api, "_get_crumb").mockResolvedValue(null);
    const postSpy = spyOn(jenkins_api, "_post_for_location").mockImplementation(
      async (p: string, opts?: any) => {
        captured.path = p;
        captured.data = opts?.data ?? null;
        return null;
      },
    );
    const baseSpy = spyOn(jenkins_api, "_base_url").mockReturnValue("https://ci");
    try {
      await jenkins_api.cmd_trigger({ job: "a/b", param: null, wait: false });
      expect(captured.path.endsWith("/job/a/job/b/build")).toBe(true);
      expect(captured.data).toBeNull();
    } finally {
      resolveSpy.mockRestore();
      crumbSpy.mockRestore();
      postSpy.mockRestore();
      baseSpy.mockRestore();
    }
  });

  test("trigger with params uses form body not URL", async () => {
    const captured: any = {};
    const resolveSpy = spyOn(jenkins_api, "_resolve_job").mockReturnValue({
      path: "a/b",
      url: "https://ci/job/a/job/b/",
    });
    const crumbSpy = spyOn(jenkins_api, "_get_crumb").mockResolvedValue(null);
    const postSpy = spyOn(jenkins_api, "_post_for_location").mockImplementation(
      async (p: string, opts?: any) => {
        captured.path = p;
        captured.data = opts?.data ?? null;
        captured.headers = opts?.headers ?? {};
        return null;
      },
    );
    const baseSpy = spyOn(jenkins_api, "_base_url").mockReturnValue("https://ci");
    try {
      await jenkins_api.cmd_trigger({ job: "a/b", param: ["BRANCH=main"], wait: false });
      expect(captured.path.endsWith("/job/a/job/b/buildWithParameters")).toBe(true);
      expect(captured.path).not.toContain("BRANCH");
      // Body is a Uint8Array of "BRANCH=main"
      const asText = new TextDecoder().decode(captured.data);
      expect(asText).toBe("BRANCH=main");
      expect(captured.headers["Content-Type"]).toBe("application/x-www-form-urlencoded");
    } finally {
      resolveSpy.mockRestore();
      crumbSpy.mockRestore();
      postSpy.mockRestore();
      baseSpy.mockRestore();
    }
  });

  test("trigger includes crumb header", async () => {
    const captured: any = {};
    const resolveSpy = spyOn(jenkins_api, "_resolve_job").mockReturnValue({
      path: "a/b",
      url: "https://ci/job/a/job/b/",
    });
    const crumbSpy = spyOn(jenkins_api, "_get_crumb").mockResolvedValue(["My-Crumb", "xyz"]);
    const postSpy = spyOn(jenkins_api, "_post_for_location").mockImplementation(
      async (_p: string, opts?: any) => {
        captured.headers = opts?.headers ?? {};
        return null;
      },
    );
    const baseSpy = spyOn(jenkins_api, "_base_url").mockReturnValue("https://ci");
    try {
      await jenkins_api.cmd_trigger({ job: "a/b", param: null, wait: false });
      expect(captured.headers["My-Crumb"]).toBe("xyz");
    } finally {
      resolveSpy.mockRestore();
      crumbSpy.mockRestore();
      postSpy.mockRestore();
      baseSpy.mockRestore();
    }
  });

  test("trigger reports queue location", async () => {
    const out: string[] = [];
    const resolveSpy = spyOn(jenkins_api, "_resolve_job").mockReturnValue({
      path: "a/b",
      url: "https://ci/job/a/job/b/",
    });
    const crumbSpy = spyOn(jenkins_api, "_get_crumb").mockResolvedValue(null);
    const postSpy = spyOn(jenkins_api, "_post_for_location").mockResolvedValue(
      "https://ci/queue/item/55/",
    );
    const baseSpy = spyOn(jenkins_api, "_base_url").mockReturnValue("https://ci");
    const originalLog = console.log;
    console.log = (...args: any[]) => {
      out.push(args.map((a) => String(a)).join(" "));
    };
    try {
      await jenkins_api.cmd_trigger({ job: "a/b", param: null, wait: false });
      const joined = out.join("\n");
      expect(joined).toContain("https://ci/queue/item/55/");
    } finally {
      console.log = originalLog;
      resolveSpy.mockRestore();
      crumbSpy.mockRestore();
      postSpy.mockRestore();
      baseSpy.mockRestore();
    }
  });
});

describe("QueuePollTest", () => {
  test("poll returns build number when executable ready", async () => {
    // First poll: not yet started. Second poll: executable assigned.
    const responses = [
      { why: "In the quiet period" },
      { executable: { number: 123, url: "https://ci/job/a/123/" } },
    ];
    let call = 0;
    const reqSpy = spyOn(jenkins_api, "_request").mockImplementation(async () => {
      return responses[call++];
    });
    const sleepOrig = jenkins_api._sleep.fn;
    jenkins_api._sleep.fn = async () => {};
    try {
      const num = await jenkins_api._poll_queue_for_build("https://ci/queue/item/55/", 5, 0.0);
      expect(num).toBe(123);
    } finally {
      reqSpy.mockRestore();
      jenkins_api._sleep.fn = sleepOrig;
    }
  });

  test("poll gives up and returns null", async () => {
    const reqSpy = spyOn(jenkins_api, "_request").mockResolvedValue({ why: "waiting" });
    const sleepOrig = jenkins_api._sleep.fn;
    jenkins_api._sleep.fn = async () => {};
    try {
      const num = await jenkins_api._poll_queue_for_build("https://ci/queue/item/55/", 3, 0.0);
      expect(num).toBeNull();
    } finally {
      reqSpy.mockRestore();
      jenkins_api._sleep.fn = sleepOrig;
    }
  });
});

describe("LogTest", () => {
  test("default uses lastCompletedBuild", async () => {
    const captured: any = {};
    const resolveSpy = spyOn(jenkins_api, "_resolve_job").mockReturnValue({
      path: "a/b",
      url: "https://ci/job/a/job/b/",
    });
    const reqSpy = spyOn(jenkins_api, "_request").mockImplementation(async (_m: string, p: string) => {
      captured.path = p;
      return "line1\nline2\n";
    });
    const baseSpy = spyOn(jenkins_api, "_base_url").mockReturnValue("https://ci");
    try {
      await jenkins_api.cmd_log({ job: "a/b", build: null, tail: null });
      expect(captured.path).toContain("/lastCompletedBuild/consoleText");
    } finally {
      resolveSpy.mockRestore();
      reqSpy.mockRestore();
      baseSpy.mockRestore();
    }
  });

  test("specific build number", async () => {
    const captured: any = {};
    const resolveSpy = spyOn(jenkins_api, "_resolve_job").mockReturnValue({
      path: "a/b",
      url: "https://ci/job/a/job/b/",
    });
    const reqSpy = spyOn(jenkins_api, "_request").mockImplementation(async (_m: string, p: string) => {
      captured.path = p;
      return "x\n";
    });
    const baseSpy = spyOn(jenkins_api, "_base_url").mockReturnValue("https://ci");
    try {
      await jenkins_api.cmd_log({ job: "a/b", build: 37, tail: null });
      expect(captured.path).toContain("/37/consoleText");
    } finally {
      resolveSpy.mockRestore();
      reqSpy.mockRestore();
      baseSpy.mockRestore();
    }
  });

  test("tail truncates client-side", () => {
    expect(jenkins_api._tail("a\nb\nc\nd\ne", 2)).toBe("d\ne");
  });

  test("tail larger than lines returns all", () => {
    expect(jenkins_api._tail("a\nb", 10)).toBe("a\nb");
  });
});
