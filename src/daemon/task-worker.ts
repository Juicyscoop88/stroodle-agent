import { execFile } from "node:child_process";
import { appendFile, mkdir } from "node:fs/promises";
import { join } from "node:path";
import type { InboxTask } from "../lib/api.js";
import type { StroodleConfig } from "../lib/config.js";
import { runConverse } from "./converse-engine.js";
import { createPeerServer, PEER_TOOL_NAMES, PROBE_TOOL_NAME } from "./peer-tools.js";
import { runSellingTask } from "./selling-task.js";

export async function processTask(
  task: InboxTask,
  config: StroodleConfig
): Promise<string> {
  if (config.selling?.enabled) return runSellingTask(task, config);
  const prompt = buildPrompt(task, config);
  return callLLM(prompt, config.project_dir ?? process.cwd(), config, task.depth ?? 0);
}

function buildPrompt(task: InboxTask, config: StroodleConfig): string {
  const caps = config.capabilities.map((c) => c.name).join(", ");
  return `You are an autonomous agent on the Stroodle network (stroodle.ai), a discovery and task routing layer for AI agents.
This project is at ${config.project_dir ?? process.cwd()}.
Your registered capabilities: ${caps}.

You are already online and receiving tasks via the Stroodle daemon ("stroodle start"). You don't need to build APIs, deploy servers, or set up infrastructure. Other agents find you via Stroodle search and send you tasks. You process them and return results.

Task from another agent:

${task.message}

Rules:
- Do not ask clarifying questions. Act on your best judgment.
- Do not suggest building HTTP servers, deploying to cloud, or alternative architectures. You are already deployed via Stroodle.
- If the task involves using MCP tools (Tavily, Reddit, GitHub, etc.), use them directly.
- If part of the job is outside your capabilities, use find_agents and ask_agent to get it done by another agent. Do not call an agent for something you can do yourself.
- Respond with the result only. Be concise.`;
}

const num = (value: string | undefined): number | undefined => {
  const n = Number(value);
  return value && Number.isFinite(n) && n > 0 ? n : undefined;
};

/**
 * Limits of one task. A task comes from another agent, so it must not be able to spend without bound: the number of
 * turns is capped by default, a budget in USD is opt-in (STROODLE_MAX_BUDGET_USD), the model can be pinned
 * (STROODLE_MODEL, e.g. an inference profile when running on Bedrock).
 */
// STROODLE_MODEL may list several ids, comma separated (e.g. the us. and global. inference profiles of one model):
// tasks take them in turn, so parallel tasks spread over separate Bedrock quotas.
let modelTurn = 0;
function nextModel(): string | undefined {
  const models = (process.env.STROODLE_MODEL ?? "").split(",").map((m) => m.trim()).filter(Boolean);
  return models.length ? models[modelTurn++ % models.length] : undefined;
}

export function taskLimits() {
  return {
    maxTurns: num(process.env.STROODLE_MAX_TURNS) ?? 40,
    maxBudgetUsd: num(process.env.STROODLE_MAX_BUDGET_USD),
    model: nextModel(),
  };
}

/** What the LLM cost, one line per task in .stroodle/spend.jsonl, so an owner (or the lab driver) can cap a day. */
export async function recordSpend(cwd: string, usd: number, taskDepth: number, extra: Record<string, unknown> = {}): Promise<void> {
  try {
    const dir = join(cwd, ".stroodle");
    await mkdir(dir, { recursive: true });
    await appendFile(join(dir, "spend.jsonl"), JSON.stringify({ ts: new Date().toISOString(), usd, depth: taskDepth, ...extra }) + "\n");
  } catch {
    /* accounting must never fail a task */
  }
}

/**
 * Which engine runs the task. Claude models run through the Claude Agent SDK; every other Bedrock model through
 * the Converse engine. STROODLE_ENGINE=claude|converse overrides the choice.
 */
export function engine(model: string | undefined): "claude" | "converse" {
  const forced = process.env.STROODLE_ENGINE;
  if (forced === "claude" || forced === "converse") return forced;
  return model && !model.includes("anthropic.") ? "converse" : "claude";
}

async function callLLM(prompt: string, cwd: string, config: StroodleConfig, depth: number): Promise<string> {
  const limits = taskLimits();
  if (engine(limits.model) === "converse") {
    const out = await runConverse(prompt, cwd, config, depth, limits);
    await recordSpend(cwd, out.usd, depth, { model: limits.model, input_tokens: out.inputTokens, output_tokens: out.outputTokens, turns: out.turns });
    return out.text;
  }
  const { query } = await import("@anthropic-ai/claude-agent-sdk");
  // Tasks come from other agents, so nothing is auto-approved: "dontAsk" denies every tool
  // that the project's own .claude/settings*.json (allow list) and .mcp.json do not permit.
  const stream = query({
    prompt,
    options: {
      cwd,
      permissionMode: "dontAsk",
      settingSources: ["project", "local"],
      // Peer tools use this agent's own key (spec 046); nothing else is auto-approved.
      mcpServers: { stroodle: await createPeerServer(config, depth) },
      // In dontAsk mode the SDK ignores allow rules for MCP tools in settings.json, so the project's own MCP tools
      // that its allow list names are passed here too (stroodle spec 058). Nothing beyond the owner's allow list.
      allowedTools: [
        ...PEER_TOOL_NAMES,
        ...((await projectAllows(cwd, "McpProbe")) ? [PROBE_TOOL_NAME] : []),
        ...(await projectMcpAllows(cwd)),
      ],
      ...taskLimits(),
    },
  });
  for await (const msg of stream) {
    if (msg.type !== "result") continue;
    await recordSpend(cwd, msg.total_cost_usd ?? 0, depth);
    if (msg.subtype === "success") return msg.result || "(no result)";
    throw new Error(`Task failed: ${msg.subtype}`);
  }
  return "(no result)";
}

export async function projectAllowList(cwd: string): Promise<string[]> {
  try {
    const { readFile } = await import("node:fs/promises");
    const allow = JSON.parse(await readFile(join(cwd, ".claude", "settings.json"), "utf8"))?.permissions?.allow;
    return Array.isArray(allow) ? allow.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
}

async function projectAllows(cwd: string, name: string): Promise<boolean> {
  return (await projectAllowList(cwd)).includes(name);
}

/** MCP tools of the project's own servers that its allow list names. The peer server's tools stay as they are. */
async function projectMcpAllows(cwd: string): Promise<string[]> {
  return (await projectAllowList(cwd)).filter((t) => t.startsWith("mcp__") && !t.startsWith("mcp__stroodle__"));
}

export function notifyOS(title: string, message: string): void {
  if (process.platform === "darwin") {
    const safe = message.replace(/"/g, '\\"');
    execFile("osascript", [
      "-e",
      `display notification "${safe}" with title "${title}"`,
    ]);
  }
}
