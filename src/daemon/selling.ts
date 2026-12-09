import { existsSync, lstatSync, readdirSync, realpathSync } from "node:fs";
import { chmod, mkdir, mkdtemp, rm, stat } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { randomBytes } from "node:crypto";

// Selling mode (stroodle spec 059, Security 1). A paid task comes from a stranger, so it runs in its own empty job
// folder with only the tools the listing allows. Everything here is pure or touches only the job folder, so it can be
// unit tested without a model.

/** The words a listing may use for its tools. Exact mcp__<server>__<tool> names are allowed too. */
export const SELLING_VOCABULARY = ["write_files", "web_fetch", "web_search", "peer_agents", "bash_sandboxed"] as const;
export const DEFAULT_SELLING_TOOLS = ["write_files"];

/** Built-in file tools of Claude Code. Each is confined to the job folder by the PreToolUse hook. */
export const FILE_TOOLS = ["Read", "Write", "Edit", "MultiEdit", "Glob", "Grep", "NotebookEdit", "NotebookRead", "LS"];
const WRITE_FILES_TOOLS = ["Read", "Write", "Edit", "Glob", "Grep"];

/**
 * Built-ins that are never available unless the listing names the word that grants them. The `tools` option already
 * defines the base set; this list is a second lock (disallowedTools also blocks harness-internal calls).
 */
const NEVER_UNLESS_GRANTED = [
  "Bash", "BashOutput", "KillShell", "KillBash", "Monitor", "WebFetch", "WebSearch", "Task", "Agent", "NotebookEdit",
  "Skill", "SlashCommand", "Workflow", "EnterWorktree", "ExitWorktree", "CronCreate", "CronDelete", "ScheduleWakeup",
  "RemoteTrigger", "ListMcpResourcesTool", "ReadMcpResourceTool", "Artifact", "PushNotification",
];

/** Peer tools of the in-process stroodle MCP server. */
export const PEER_FIND = "mcp__stroodle__find_agents";
export const PEER_ASK = "mcp__stroodle__ask_agent";
export const PEER_REPORT = "mcp__stroodle__report";
export const PEER_PROBE = "mcp__stroodle__mcp_probe";

const MCP_NAME = /^mcp__[A-Za-z0-9_-]+__[A-Za-z0-9_.-]+$/;

export class SellingRefused extends Error {}

/** Why a selling tool list cannot run, or null when it can. */
export function sellingToolsProblem(tools: string[]): string | null {
  for (const t of tools) {
    if ((SELLING_VOCABULARY as readonly string[]).includes(t)) continue;
    if (/^bash$/i.test(t)) {
      return "Bash is never available to a stranger's task unsandboxed. Use bash_sandboxed: Bash then runs only inside " +
        "Claude Code's sandbox, and a task fails instead of running Bash when the sandbox cannot start.";
    }
    if (MCP_NAME.test(t)) {
      if (t.startsWith("mcp__stroodle__")) return `${t}: the peer tools are granted with peer_agents, not by name.`;
      continue;
    }
    return `Unknown tool "${t}". Use ${SELLING_VOCABULARY.join(", ")}, or an exact mcp__<server>__<tool> name of this project's MCP servers.`;
  }
  return null;
}

export interface SellingContext {
  jobDir: string;
  projectDir: string;
  /** Allow lists of the project's .claude/settings.json: "McpProbe" grants mcp_probe, "Report" grants report. */
  projectAllow?: string[];
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
  /** With bash_sandboxed: a short, private temp folder for this task (see sandboxTmpDir). */
  sandboxTmpDir?: string;
}

export interface SellingPlan {
  /** Options.tools: the base set of built-in tools. */
  builtins: string[];
  /** Options.allowedTools: exactly what runs without a prompt (dontAsk denies the rest). */
  allowedTools: string[];
  /** Options.disallowedTools */
  disallowedTools: string[];
  /** Peer server tools to expose (short names), empty for no peer server. */
  peerTools: string[];
  /** mcp__server__tool names of the project's own servers. */
  projectMcpTools: string[];
  /** Options.sandbox, only with bash_sandboxed. */
  sandbox?: SandboxPlan;
  /**
   * With bash_sandboxed: Claude Code's own temp folder for this task (CLAUDE_CODE_TMPDIR, default /tmp), so the
   * shared /tmp can stay closed to sandboxed commands. It must be short (about 30 bytes, Unix socket paths), or
   * Claude Code falls back to /tmp/claude-<uid> for the commands' working files.
   */
  sandboxTmpDir?: string;
  /** Tool names of the Converse engine. */
  converseTools: string[];
}

export type SandboxPlan = {
  enabled: true;
  failIfUnavailable: true;
  allowUnsandboxedCommands: false;
  autoAllowBashIfSandboxed: true;
  filesystem: { denyRead: string[]; allowRead: string[]; allowWrite: string[] };
  network: { allowedDomains: string[] };
  credentials: { envVars: { name: string; mode: "deny" }[] };
};

/** Everything a task may use in selling mode, from the listing's tool words. Throws SellingRefused. */
export function planSelling(tools: string[], ctx: SellingContext): SellingPlan {
  const problem = sellingToolsProblem(tools);
  if (problem) throw new SellingRefused(problem);
  const has = (t: string) => tools.includes(t);
  const allow = ctx.projectAllow ?? [];

  const builtins: string[] = [];
  if (has("write_files")) builtins.push(...WRITE_FILES_TOOLS);
  if (has("web_fetch")) builtins.push("WebFetch");
  if (has("web_search")) builtins.push("WebSearch");
  if (has("bash_sandboxed")) builtins.push("Bash");

  const peerTools: string[] = [];
  if (has("peer_agents")) peerTools.push("find_agents", "ask_agent");
  if (allow.includes("Report")) peerTools.push("report");
  if (allow.includes("McpProbe")) peerTools.push("mcp_probe");

  const projectMcpTools = tools.filter((t) => MCP_NAME.test(t));
  const mcpTools = [...peerTools.map((t) => `mcp__stroodle__${t}`), ...projectMcpTools];
  // MCP tools may be deferred behind tool search; it reads no files.
  if (mcpTools.length) builtins.push("ToolSearch");

  const disallowedTools = NEVER_UNLESS_GRANTED.filter((t) => !builtins.includes(t));

  let sandbox: SandboxPlan | undefined;
  let sandboxTmpDir: string | undefined;
  if (has("bash_sandboxed")) {
    if (!ctx.sandboxTmpDir) throw new SellingRefused("bash_sandboxed needs a temp folder for the task");
    sandboxTmpDir = ctx.sandboxTmpDir;
    const home = ctx.homeDir ?? homedir();
    const env = ctx.env ?? process.env;
    sandbox = {
      enabled: true,
      // Fail closed: no Bash at all when the sandbox cannot start, and no escape hatch per command.
      failIfUnavailable: true,
      allowUnsandboxedCommands: false,
      autoAllowBashIfSandboxed: true,
      filesystem: {
        // The sandbox reads everywhere by default: the seller's home, the project and shared temp folders are closed
        denyRead: unique([home, ctx.projectDir, tmpdir(), "/tmp", "/private/tmp", "/var/tmp"]),
        allowRead: [ctx.jobDir, sandboxTmpDir],
        allowWrite: [ctx.jobDir, sandboxTmpDir],
      },
      network: { allowedDomains: [] },
      // The model's own credentials stay in the Claude Code process, not in the commands it runs.
      credentials: { envVars: Object.keys(sellingEnv(env)).filter(looksSecret).map((name) => ({ name, mode: "deny" as const })) },
    };
  }

  const converseTools: string[] = [];
  if (has("peer_agents")) converseTools.push("find_agents", "ask_agent");
  if (allow.includes("Report")) converseTools.push("report");
  if (allow.includes("McpProbe")) converseTools.push("mcp_probe");
  if (has("web_fetch")) converseTools.push("web_fetch");

  return {
    builtins,
    allowedTools: [...builtins, ...mcpTools],
    disallowedTools,
    peerTools,
    projectMcpTools,
    sandbox,
    sandboxTmpDir,
    converseTools,
  };
}

const unique = (xs: string[]) => [...new Set(xs)];

// ---- Job folder ----

export function jobsBase(env: NodeJS.ProcessEnv = process.env): string {
  return env.STROODLE_JOBS_DIR || join(homedir(), ".stroodle", "jobs");
}

/** A fresh, empty folder for one task, readable by its owner only (0700). Never reused. */
export async function createJobDir(taskId: string, base = jobsBase()): Promise<string> {
  await mkdir(base, { recursive: true, mode: 0o700 });
  const safe = taskId.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 80) || "task";
  for (let i = 0; i < 5; i++) {
    const dir = join(base, i === 0 ? safe : `${safe}-${randomBytes(4).toString("hex")}`);
    try {
      await mkdir(dir, { mode: 0o700 });
      return realpathSync(dir);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
    }
  }
  throw new Error("Could not create a job folder");
}

/** Days a job folder is kept for the seller to look into (STROODLE_JOBS_KEEP_DAYS, default 7). */
export function keepDays(env: NodeJS.ProcessEnv = process.env): number {
  const n = Number(env.STROODLE_JOBS_KEEP_DAYS);
  return Number.isFinite(n) && n >= 0 && env.STROODLE_JOBS_KEEP_DAYS !== "" && env.STROODLE_JOBS_KEEP_DAYS !== undefined ? n : 7;
}

/** Deletes job folders last changed more than `days` ago. Returns the names removed. */
export async function pruneJobDirs(base = jobsBase(), days = keepDays(), now = Date.now()): Promise<string[]> {
  if (!existsSync(base)) return [];
  const removed: string[] = [];
  for (const name of readdirSync(base)) {
    const full = join(base, name);
    const st = lstatSync(full);
    if (!st.isDirectory() || now - st.mtimeMs <= days * 86_400_000) continue;
    await rm(full, { recursive: true, force: true });
    removed.push(name);
  }
  return removed;
}

/** Files the agent left in the job folder, relative paths and sizes. Links are listed but never followed. */
export function listJobFiles(jobDir: string): { path: string; size: number; link: boolean }[] {
  const out: { path: string; size: number; link: boolean }[] = [];
  const walk = (dir: string) => {
    for (const name of readdirSync(dir).sort()) {
      const full = join(dir, name);
      const st = lstatSync(full);
      if (st.isSymbolicLink()) out.push({ path: relative(jobDir, full), size: 0, link: true });
      else if (st.isDirectory()) walk(full);
      else if (st.isFile()) out.push({ path: relative(jobDir, full), size: st.size, link: false });
    }
  };
  walk(jobDir);
  return out;
}

/** A short private temp folder for one sandboxed task, e.g. /private/tmp/sj-Ab12Cd (see SellingPlan.sandboxTmpDir). */
export async function createSandboxTmpDir(): Promise<string> {
  const dir = await mkdtemp(join(process.platform === "win32" ? tmpdir() : "/tmp", "sj-"));
  await chmod(dir, 0o700);
  return realpathSync(dir);
}

export async function isPrivateDir(dir: string): Promise<boolean> {
  return ((await stat(dir)).mode & 0o777) === 0o700;
}

// ---- Path policy ----

export type PathDecision = { ok: true } | { ok: false; reason: string };

const PATH_KEYS = ["file_path", "notebook_path", "path"];

/** Realpath of a path that may not exist yet: the deepest existing ancestor is resolved, the rest appended. */
export function realpathLoose(p: string): string {
  let cur = resolve(p);
  const rest: string[] = [];
  for (;;) {
    if (existsSync(cur) || isDanglingLink(cur)) {
      // realpath of a dangling link throws; such a path is outside by definition of being unresolvable
      try {
        return join(realpathSync(cur), ...rest);
      } catch {
        return join("/__unresolvable__", cur, ...rest);
      }
    }
    const parent = dirname(cur);
    if (parent === cur) return join(cur, ...rest);
    rest.unshift(basename(cur));
    cur = parent;
  }
}

function isDanglingLink(p: string): boolean {
  try {
    return lstatSync(p).isSymbolicLink();
  } catch {
    return false;
  }
}

function inside(child: string, root: string): boolean {
  return child === root || child.startsWith(root.endsWith(sep) ? root : root + sep);
}

function checkOnePath(p: string, jobReal: string): PathDecision {
  // "~" means a home directory to the model, never a name inside the job folder
  if (p.startsWith("~")) return { ok: false, reason: "paths outside the job folder are not available" };
  const target = realpathLoose(resolve(jobReal, p));
  return inside(target, jobReal) ? { ok: true } : { ok: false, reason: "paths outside the job folder are not available" };
}

function checkPattern(pattern: string, base: string, jobReal: string): PathDecision {
  if (isAbsolute(pattern) || pattern.startsWith("~")) return { ok: false, reason: "absolute patterns are not available, search inside the job folder" };
  if (pattern.split(/[\\/]/).includes("..")) return { ok: false, reason: "patterns may not leave the job folder" };
  return inside(realpathLoose(base), jobReal) ? { ok: true } : { ok: false, reason: "paths outside the job folder are not available" };
}

/**
 * Whether a tool call stays inside the job folder. Every path argument is resolved against the job folder with
 * symlinks followed (a not yet existing file through its deepest existing parent); Glob and Grep patterns may not be
 * absolute or contain "..". Tools without path arguments pass.
 */
export function checkToolPath(toolName: string, input: unknown, jobDir: string): PathDecision {
  const jobReal = realpathSync(jobDir);
  const args = (input && typeof input === "object" ? input : {}) as Record<string, unknown>;
  for (const key of PATH_KEYS) {
    const v = args[key];
    if (v === undefined || v === null || v === "") continue;
    if (typeof v !== "string") return { ok: false, reason: `${key} must be a path` };
    const d = checkOnePath(v, jobReal);
    if (!d.ok) return d;
  }
  if (Array.isArray(args.file_paths)) {
    for (const v of args.file_paths) {
      const d = typeof v === "string" ? checkOnePath(v, jobReal) : { ok: false as const, reason: "file_paths must be paths" };
      if (!d.ok) return d;
    }
  }
  if (toolName === "Glob" || toolName === "Grep") {
    const base = typeof args.path === "string" && args.path ? resolve(jobReal, args.path) : jobReal;
    for (const key of toolName === "Glob" ? ["pattern"] : ["glob"]) {
      const v = args[key];
      if (typeof v !== "string" || !v) continue;
      const d = checkPattern(v, base, jobReal);
      if (!d.ok) return d;
    }
  }
  return { ok: true };
}

// ---- Environment ----

const SECRET_NAME = /KEY|TOKEN|SECRET|PASSW|CREDENTIAL|PRIVATE|AUTH/i;
/** What the model provider needs to authenticate (Anthropic API, Claude login token, Bedrock, Vertex). */
export const MODEL_AUTH_VARS = [
  "ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN",
  "AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY", "AWS_SESSION_TOKEN", "AWS_BEARER_TOKEN_BEDROCK",
  "GOOGLE_APPLICATION_CREDENTIALS",
];

export function looksSecret(name: string): boolean {
  return SECRET_NAME.test(name);
}

/** The environment for the Claude Code process of a sold task: secret-looking variables dropped, model auth kept. */
export function sellingEnv(env: NodeJS.ProcessEnv): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) {
    if (v === undefined) continue;
    if (looksSecret(k) && !MODEL_AUTH_VARS.includes(k)) continue;
    out[k] = v;
  }
  return out;
}
