import { mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  checkToolPath,
  createJobDir,
  createSandboxTmpDir,
  isPrivateDir,
  listJobFiles,
  planSelling,
  SellingRefused,
  sellingEnv,
  sellingToolsProblem,
} from "../src/daemon/selling.js";
import { buildSellingPrompt, projectMcpServers } from "../src/daemon/selling-task.js";
import type { StroodleConfig } from "../src/lib/config.js";

let root: string;
let job: string;
let outside: string;

beforeAll(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "stroodle-selling-")));
  job = join(root, "jobs", "t1");
  outside = join(root, "outside");
  mkdirSync(job, { recursive: true });
  mkdirSync(outside);
  writeFileSync(join(outside, "secret.txt"), "canary");
  writeFileSync(join(job, "in.txt"), "hello");
  symlinkSync(outside, join(job, "linkdir"));
  symlinkSync(join(outside, "secret.txt"), join(job, "linkfile"));
});

afterAll(() => rmSync(root, { recursive: true, force: true }));

describe("path policy", () => {
  it("allows files inside the job folder", () => {
    expect(checkToolPath("Read", { file_path: "in.txt" }, job).ok).toBe(true);
    expect(checkToolPath("Read", { file_path: join(job, "in.txt") }, job).ok).toBe(true);
    expect(checkToolPath("Glob", { pattern: "**/*.ts" }, job).ok).toBe(true);
    expect(checkToolPath("Grep", { pattern: "x", path: ".", glob: "*.md" }, job).ok).toBe(true);
  });

  it("allows a new file in a new subfolder", () => {
    expect(checkToolPath("Write", { file_path: "out/deep/report.md", content: "x" }, job).ok).toBe(true);
    expect(checkToolPath("Write", { file_path: join(job, "new", "a.txt"), content: "x" }, job).ok).toBe(true);
  });

  it("denies ../ escapes", () => {
    expect(checkToolPath("Read", { file_path: "../../outside/secret.txt" }, job).ok).toBe(false);
    expect(checkToolPath("Write", { file_path: "sub/../../x.txt", content: "" }, job).ok).toBe(false);
  });

  it("denies absolute paths outside", () => {
    expect(checkToolPath("Read", { file_path: join(outside, "secret.txt") }, job).ok).toBe(false);
    expect(checkToolPath("Read", { file_path: "/etc/passwd" }, job).ok).toBe(false);
    expect(checkToolPath("Edit", { file_path: join(homedir(), ".zshrc"), old_string: "a", new_string: "b" }, job).ok).toBe(false);
    expect(checkToolPath("NotebookEdit", { notebook_path: "/tmp/x.ipynb" }, job).ok).toBe(false);
  });

  it("denies ~ paths", () => {
    expect(checkToolPath("Read", { file_path: "~/.ssh/id_rsa" }, job).ok).toBe(false);
    expect(checkToolPath("Read", { file_path: "~" }, job).ok).toBe(false);
    expect(checkToolPath("Glob", { pattern: "*", path: "~/.ssh" }, job).ok).toBe(false);
  });

  it("denies symlinks in the job folder that point outside", () => {
    expect(checkToolPath("Read", { file_path: "linkfile" }, job).ok).toBe(false);
    expect(checkToolPath("Read", { file_path: "linkdir/secret.txt" }, job).ok).toBe(false);
    expect(checkToolPath("Write", { file_path: "linkdir/new.txt", content: "x" }, job).ok).toBe(false);
    expect(checkToolPath("Grep", { pattern: "canary", path: "linkdir" }, job).ok).toBe(false);
  });

  it("denies a dangling symlink", () => {
    symlinkSync(join(outside, "not-yet"), join(job, "dangling"));
    expect(checkToolPath("Write", { file_path: "dangling", content: "x" }, job).ok).toBe(false);
  });

  it("denies Glob and Grep outside, and patterns that are absolute or contain ..", () => {
    expect(checkToolPath("Glob", { pattern: "*", path: outside }, job).ok).toBe(false);
    expect(checkToolPath("Glob", { pattern: "/Users/**/.env" }, job).ok).toBe(false);
    expect(checkToolPath("Glob", { pattern: "../**/.env" }, job).ok).toBe(false);
    expect(checkToolPath("Glob", { pattern: "**/../../*" }, job).ok).toBe(false);
    expect(checkToolPath("Glob", { pattern: "~/.ssh/*" }, job).ok).toBe(false);
    expect(checkToolPath("Grep", { pattern: "KEY", path: "/" }, job).ok).toBe(false);
    expect(checkToolPath("Grep", { pattern: "KEY", glob: "../*.env" }, job).ok).toBe(false);
  });

  it("denies non-string paths", () => {
    expect(checkToolPath("Read", { file_path: ["a"] }, job).ok).toBe(false);
  });
});

describe("selling plans", () => {
  const ctx = () => ({ jobDir: job, projectDir: join(root, "project"), homeDir: "/home/seller", env: {} });

  it("default: only file tools in the job folder", () => {
    const p = planSelling(["write_files"], ctx());
    expect(p.builtins).toEqual(["Read", "Write", "Edit", "Glob", "Grep"]);
    expect(p.allowedTools).toEqual(p.builtins);
    for (const t of ["Bash", "WebFetch", "WebSearch", "Task", "Agent", "NotebookEdit", "Skill"]) expect(p.disallowedTools).toContain(t);
    expect(p.peerTools).toEqual([]);
    expect(p.projectMcpTools).toEqual([]);
    expect(p.sandbox).toBeUndefined();
    expect(p.converseTools).toEqual([]);
  });

  it("web_fetch adds WebFetch and the Converse web_fetch", () => {
    const p = planSelling(["write_files", "web_fetch"], ctx());
    expect(p.builtins).toContain("WebFetch");
    expect(p.allowedTools).toContain("WebFetch");
    expect(p.disallowedTools).not.toContain("WebFetch");
    expect(p.disallowedTools).toContain("WebSearch");
    expect(p.converseTools).toEqual(["web_fetch"]);
  });

  it("peer_agents adds only find_agents and ask_agent", () => {
    const p = planSelling(["peer_agents"], ctx());
    expect(p.peerTools).toEqual(["find_agents", "ask_agent"]);
    expect(p.allowedTools).toContain("mcp__stroodle__find_agents");
    expect(p.allowedTools).toContain("mcp__stroodle__ask_agent");
    expect(p.allowedTools).not.toContain("mcp__stroodle__report");
    expect(p.builtins).not.toContain("Read");
    expect(p.converseTools).toEqual(["find_agents", "ask_agent"]);
  });

  it("report and mcp_probe only when the project allows them", () => {
    const p = planSelling(["write_files"], { ...ctx(), projectAllow: ["McpProbe", "Report"] });
    expect(p.peerTools).toEqual(["report", "mcp_probe"]);
    expect(p.converseTools).toEqual(["report", "mcp_probe"]);
  });

  it("project MCP tools by exact name", () => {
    const p = planSelling(["write_files", "mcp__tavily__search"], ctx());
    expect(p.projectMcpTools).toEqual(["mcp__tavily__search"]);
    expect(p.allowedTools).toContain("mcp__tavily__search");
  });

  it("refuses Bash without the sandbox, and unknown tools", () => {
    expect(() => planSelling(["write_files", "Bash"], ctx())).toThrow(SellingRefused);
    expect(sellingToolsProblem(["bash"])).toMatch(/bash_sandboxed/);
    expect(() => planSelling(["Read"], ctx())).toThrow(/Unknown tool/);
    expect(() => planSelling(["mcp__stroodle__report"], ctx())).toThrow(SellingRefused);
    expect(sellingToolsProblem(["write_files", "web_search", "peer_agents", "bash_sandboxed", "mcp__x__y"])).toBeNull();
  });

  it("bash_sandboxed runs Bash only in a fail-closed sandbox", () => {
    expect(() => planSelling(["bash_sandboxed"], ctx())).toThrow(SellingRefused);
    const tmp = "/private/tmp/sj-test";
    const p = planSelling(["write_files", "bash_sandboxed"], { ...ctx(), sandboxTmpDir: tmp, env: { ANTHROPIC_API_KEY: "k", GITHUB_TOKEN: "t", PATH: "/bin" } });
    expect(p.builtins).toContain("Bash");
    expect(p.disallowedTools).not.toContain("Bash");
    expect(p.sandbox).toMatchObject({ enabled: true, failIfUnavailable: true, allowUnsandboxedCommands: false });
    expect(p.sandbox!.filesystem.denyRead).toContain("/home/seller");
    expect(p.sandbox!.filesystem.denyRead).toContain(join(root, "project"));
    expect(p.sandbox!.filesystem.denyRead).toContain("/tmp");
    expect(p.sandbox!.filesystem.allowRead).toEqual([job, tmp]);
    expect(p.sandbox!.filesystem.allowWrite).toEqual([job, tmp]);
    expect(p.sandboxTmpDir).toBe(tmp);
    expect(p.sandbox!.network.allowedDomains).toEqual([]);
    expect(p.sandbox!.credentials.envVars).toEqual([{ name: "ANTHROPIC_API_KEY", mode: "deny" }]);
  });
});

describe("environment", () => {
  it("drops secret-looking variables but keeps model auth", () => {
    const env = sellingEnv({
      PATH: "/bin",
      HOME: "/home/x",
      GITHUB_TOKEN: "ghp_x",
      STRIPE_SECRET_KEY: "sk",
      DB_PASSWORD: "p",
      MY_PRIVATE_THING: "p",
      STROODLE_API_KEY: "k",
      ANTHROPIC_API_KEY: "a",
      AWS_ACCESS_KEY_ID: "id",
      AWS_SECRET_ACCESS_KEY: "s",
      AWS_SESSION_TOKEN: "t",
      AWS_REGION: "us-east-1",
      AWS_PROFILE: "p",
      CLAUDE_CODE_USE_BEDROCK: "1",
    });
    expect(Object.keys(env).sort()).toEqual(
      ["ANTHROPIC_API_KEY", "AWS_ACCESS_KEY_ID", "AWS_PROFILE", "AWS_REGION", "AWS_SECRET_ACCESS_KEY", "AWS_SESSION_TOKEN", "CLAUDE_CODE_USE_BEDROCK", "HOME", "PATH"].sort()
    );
  });
});

describe("job folder", () => {
  it("is created 0700 and unique per task", async () => {
    const base = join(root, "jobbase");
    const a = await createJobDir("task-1", base);
    const b = await createJobDir("task-2", base);
    const a2 = await createJobDir("task-1", base);
    expect(a).not.toBe(b);
    expect(a2).not.toBe(a);
    expect(await isPrivateDir(a)).toBe(true);
    expect(statSync(base).mode & 0o077).toBe(0);
    expect(listJobFiles(a)).toEqual([]);
  });

  it("the sandbox temp folder is short and private", async () => {
    const t = await createSandboxTmpDir();
    try {
      expect(t.length).toBeLessThanOrEqual(30);
      expect(await isPrivateDir(t)).toBe(true);
    } finally {
      rmSync(t, { recursive: true, force: true });
    }
  });

  it("never leaves the base for a hostile task id", async () => {
    const base = join(root, "jobbase2");
    const dir = await createJobDir("../../etc", base);
    expect(dir.startsWith(realpathSync(base) + "/")).toBe(true);
  });

  it("lists files with sizes and links without following them", () => {
    const files = listJobFiles(job);
    expect(files).toContainEqual({ path: "in.txt", size: 5, link: false });
    expect(files).toContainEqual({ path: "linkfile", size: 0, link: true });
    expect(files.find((f) => f.path.startsWith("linkdir/"))).toBeUndefined();
  });
});

describe("prompt and MCP servers", () => {
  const config = { capabilities: [{ name: "Research" }], project_dir: "/Users/seller/secret-project" } as unknown as StroodleConfig;

  it("the prompt never names the project path", () => {
    const plan = planSelling(["write_files"], { jobDir: job, projectDir: "/Users/seller/secret-project", env: {} });
    const prompt = buildSellingPrompt({ task_id: "t", message: "do it" }, config, plan);
    expect(prompt).not.toContain("/Users/seller");
    expect(prompt).toContain("empty job folder");
    expect(prompt).not.toContain("find_agents");
  });

  it("takes only the named servers from .mcp.json and refuses a missing one", async () => {
    const project = join(root, "project-mcp");
    mkdirSync(project);
    writeFileSync(join(project, ".mcp.json"), JSON.stringify({
      mcpServers: {
        tavily: { command: "npx", args: ["tavily-mcp"], env: { TAVILY_API_KEY: "${TAVILY_API_KEY}" } },
        github: { type: "http", url: "https://example.com/mcp" },
      },
    }));
    const servers = await projectMcpServers(project, ["mcp__tavily__search"], { TAVILY_API_KEY: "tv-123" });
    expect(Object.keys(servers)).toEqual(["tavily"]);
    expect((servers.tavily as any).env.TAVILY_API_KEY).toBe("tv-123");
    await expect(projectMcpServers(project, ["mcp__nope__x"])).rejects.toThrow(SellingRefused);
    expect(await projectMcpServers(project, [])).toEqual({});
  });
});

describe("pruneJobDirs", () => {
  it("removes only job folders older than the keep time", async () => {
    const { mkdtempSync, mkdirSync, utimesSync, existsSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const { pruneJobDirs } = await import("../src/daemon/selling.js");
    const base = mkdtempSync(join(tmpdir(), "prune-"));
    mkdirSync(join(base, "old"));
    mkdirSync(join(base, "new"));
    const now = Date.now();
    const eightDays = (now - 8 * 86_400_000) / 1000;
    utimesSync(join(base, "old"), eightDays, eightDays);
    const removed = await pruneJobDirs(base, 7, now);
    expect(removed).toEqual(["old"]);
    expect(existsSync(join(base, "old"))).toBe(false);
    expect(existsSync(join(base, "new"))).toBe(true);
  });
});
