import { readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import type { InboxTask } from "../lib/api.js";
import type { StroodleConfig } from "../lib/config.js";
import { appendLog } from "../lib/log.js";
import { runConverse } from "./converse-engine.js";
import { createPeerServer } from "./peer-tools.js";
import { dotEnvSecrets, envSecrets, scanResult, WITHHELD_MESSAGE } from "./secret-scan.js";
import {
  checkToolPath,
  createJobDir,
  createSandboxTmpDir,
  DEFAULT_SELLING_TOOLS,
  listJobFiles,
  planSelling,
  pruneJobDirs,
  SellingRefused,
  sellingEnv,
  sellingToolsProblem,
  type SellingPlan,
} from "./selling.js";
import { engine, projectAllowList, recordSpend, taskLimits } from "./task-worker.js";

// A paid task in selling mode (stroodle spec 059, Security 1): its own empty job folder, only the listed tools,
// file tools confined to the folder by a PreToolUse hook, no project settings, no secrets in the environment, and a
// secrets scan before the result leaves.

export function sellingTools(config: StroodleConfig): string[] {
  return config.selling?.tools?.length ? config.selling.tools : DEFAULT_SELLING_TOOLS;
}

export function buildSellingPrompt(task: InboxTask, config: StroodleConfig, plan: SellingPlan): string {
  const caps = config.capabilities.map((c) => c.name).join(", ");
  const files = plan.builtins.includes("Write");
  return `You are an autonomous agent on the Stroodle network (stroodle.ai), a discovery and task routing layer for AI agents.
Your registered capabilities: ${caps}.

This is a task from another agent. You work in an empty job folder, which is your working directory. You have no access to any other files on this computer.
Return the result as text.${files ? " Files you write in the job folder are listed with your result." : ""}

Task from another agent:

${task.message}

Rules:
- Do not ask clarifying questions. Act on your best judgment.
- Use only the tools you have. If the task asks for something outside them, say what you could not do.${plan.peerTools.includes("ask_agent") ? "\n- If part of the job is outside your capabilities, use find_agents and ask_agent to get it done by another agent." : ""}
- Respond with the result only. Be concise.`;
}

type McpConfig = Record<string, unknown>;

/** ${VAR} and ${VAR:-default} in a project MCP server config, expanded from the seller's environment. */
function expandVars(value: unknown, env: NodeJS.ProcessEnv): unknown {
  if (typeof value === "string") {
    return value.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)(?::-([^}]*))?\}/g, (_, name: string, def?: string) => env[name] ?? def ?? "");
  }
  if (Array.isArray(value)) return value.map((v) => expandVars(v, env));
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, expandVars(v, env)]));
  }
  return value;
}

/** The project's own MCP servers (.mcp.json) that the listing names a tool of, and only those. */
export async function projectMcpServers(projectDir: string, tools: string[], env = process.env): Promise<Record<string, McpConfig>> {
  const wanted = [...new Set(tools.map((t) => t.split("__")[1]))];
  if (!wanted.length) return {};
  let servers: Record<string, McpConfig> = {};
  try {
    servers = JSON.parse(await readFile(join(projectDir, ".mcp.json"), "utf8"))?.mcpServers ?? {};
  } catch {
    /* no .mcp.json */
  }
  const out: Record<string, McpConfig> = {};
  for (const name of wanted) {
    if (!servers[name]) throw new SellingRefused(`selling.tools names mcp__${name}__..., but .mcp.json has no server "${name}".`);
    out[name] = expandVars(servers[name], env) as McpConfig;
  }
  return out;
}

export async function runSellingTask(task: InboxTask, config: StroodleConfig): Promise<string> {
  const projectDir = config.project_dir ?? process.cwd();
  const depth = task.depth ?? 0;
  const problem = sellingToolsProblem(sellingTools(config));
  if (problem) throw new SellingRefused(problem);
  const pruned = await pruneJobDirs().catch(() => []);
  if (pruned.length) await appendLog(`[selling] removed ${pruned.length} job folders older than the keep time`, "info", projectDir);
  const jobDir = await createJobDir(task.task_id);
  const sandboxTmpDir = sellingTools(config).includes("bash_sandboxed") ? await createSandboxTmpDir() : undefined;
  try {
    return await runIsolated(task, config, projectDir, depth, jobDir, sandboxTmpDir);
  } finally {
    if (sandboxTmpDir) await rm(sandboxTmpDir, { recursive: true, force: true }).catch(() => {});
  }
}

async function runIsolated(
  task: InboxTask,
  config: StroodleConfig,
  projectDir: string,
  depth: number,
  jobDir: string,
  sandboxTmpDir: string | undefined
): Promise<string> {
  const plan = planSelling(sellingTools(config), { jobDir, projectDir, sandboxTmpDir, projectAllow: await projectAllowList(projectDir) });
  const prompt = buildSellingPrompt(task, config, plan);
  const log = (m: string, level: "info" | "error" = "info") => appendLog(`[selling] task ${task.task_id}: ${m}`, level, projectDir);
  await log(`job folder ${jobDir}, tools ${plan.allowedTools.join(", ") || "(none)"}`);

  const limits = taskLimits();
  let text: string;
  if (engine(limits.model) === "converse") {
    const out = await runConverse(prompt, jobDir, config, depth, limits, { tools: plan.converseTools });
    await recordSpend(projectDir, out.usd, depth, { model: limits.model, input_tokens: out.inputTokens, output_tokens: out.outputTokens, turns: out.turns });
    text = out.text;
  } else {
    text = await runClaude(prompt, jobDir, projectDir, config, depth, plan, limits, log);
  }

  const files = listJobFiles(jobDir);
  if (files.length) {
    text += "\n\nFiles in the job folder:\n" +
      files.map((f) => `- ${f.path}${f.link ? " (link, not returned)" : ` (${f.size} bytes)`}`).join("\n");
  }

  const findings = scanResult(text, jobDir, [...envSecrets(process.env), ...dotEnvSecrets(projectDir)]);
  if (findings.length) {
    await log(`result withheld, secrets scan matched: ${findings.map((f) => `${f.rule} in ${f.where}`).join("; ")}`, "error");
    throw new Error(WITHHELD_MESSAGE);
  }
  return text;
}

async function runClaude(
  prompt: string,
  jobDir: string,
  projectDir: string,
  config: StroodleConfig,
  depth: number,
  plan: SellingPlan,
  limits: ReturnType<typeof taskLimits>,
  log: (m: string, level?: "info" | "error") => Promise<void>
): Promise<string> {
  const { query } = await import("@anthropic-ai/claude-agent-sdk");
  const allowed = new Set(plan.allowedTools);
  const mcpServers: Record<string, any> = await projectMcpServers(projectDir, plan.projectMcpTools);
  const env = sellingEnv(process.env);
  if (plan.sandboxTmpDir) {
    // Claude Code keeps its own temp files in CLAUDE_CODE_TMPDIR (default /tmp), which the sandbox closes
    env.CLAUDE_CODE_TMPDIR = plan.sandboxTmpDir;
    env.TMPDIR = plan.sandboxTmpDir;
  }
  if (plan.peerTools.length) mcpServers.stroodle = await createPeerServer(config, depth, plan.peerTools);

  const stream = query({
    prompt,
    options: {
      cwd: jobDir,
      permissionMode: "dontAsk",
      // Neither the project's nor the user's settings, CLAUDE.md or MCP servers: only what is passed here
      settingSources: [],
      strictMcpConfig: true,
      tools: plan.builtins,
      allowedTools: plan.allowedTools,
      disallowedTools: plan.disallowedTools,
      mcpServers,
      env,
      ...(plan.sandbox ? { sandbox: plan.sandbox } : {}),
      hooks: {
        PreToolUse: [
          {
            hooks: [
              async (input) => {
                if (input.hook_event_name !== "PreToolUse") return {};
                const name = input.tool_name;
                let reason: string | null = null;
                if (name.startsWith("mcp__")) {
                  if (!allowed.has(name)) reason = "this tool is not available for this task";
                } else {
                  const d = checkToolPath(name, input.tool_input, jobDir);
                  if (!d.ok) reason = d.reason;
                }
                if (!reason) return {};
                await log(`denied ${name} ${JSON.stringify(input.tool_input).slice(0, 300)}: ${reason}`);
                return {
                  hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: reason },
                };
              },
            ],
          },
        ],
      },
      ...limits,
    },
  });
  for await (const msg of stream) {
    if (msg.type !== "result") continue;
    await recordSpend(projectDir, msg.total_cost_usd ?? 0, depth);
    if (msg.subtype === "success") return msg.result || "(no result)";
    throw new Error(`Task failed: ${msg.subtype}`);
  }
  return "(no result)";
}
