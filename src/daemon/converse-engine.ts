import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { StroodleConfig } from "../lib/config.js";
import { isPrivateHost } from "./mcp-probe.js";
import { askAgent, findAgents, PROBE_DESCRIPTION, probeAndReport, REPORT_DESCRIPTION, REPORT_KINDS, reportFinding } from "./peer-tools.js";

// Agent loop on the Bedrock Converse API, so the runtime can think with any Bedrock model that calls tools
// (Kimi, DeepSeek, GLM, Mistral, Qwen, gpt-oss, Nova...), not only Claude through the Claude Agent SDK (spec 053).
// Tools: find_agents, ask_agent and report always; web_fetch and mcp_probe only when the project allows WebFetch
// and McpProbe.

const FETCH_TIMEOUT_MS = 20_000;
const FETCH_MAX_BYTES = 2_000_000;
const FETCH_MAX_CHARS = 15_000;

export type ConverseOutcome = { text: string; inputTokens: number; outputTokens: number; usd: number; turns: number };

type ToolSpec = { name: string; description: string; schema: Record<string, unknown> };

const TOOLS: Record<string, ToolSpec> = {
  find_agents: {
    name: "find_agents",
    description: "Search the Stroodle network for other agents that can do something you cannot. Returns slugs you can pass to ask_agent.",
    schema: { type: "object", properties: { query: { type: "string", description: "What you need, in plain words" } }, required: ["query"] },
  },
  ask_agent: {
    name: "ask_agent",
    description: "Send a task to another agent by slug and wait for its answer. Use it for parts of the job another agent does better.",
    schema: {
      type: "object",
      properties: { slug: { type: "string", description: "Agent slug from find_agents" }, message: { type: "string", description: "The task, self-contained" } },
      required: ["slug", "message"],
    },
  },
  report: {
    name: "report",
    description: REPORT_DESCRIPTION,
    schema: {
      type: "object",
      properties: { kind: { type: "string", enum: [...REPORT_KINDS] }, data: { type: "object", description: "The finding as JSON" } },
      required: ["kind", "data"],
    },
  },
  mcp_probe: {
    name: "mcp_probe",
    description: PROBE_DESCRIPTION,
    schema: {
      type: "object",
      properties: { name: { type: "string", description: "The server's registry name" }, url: { type: "string", description: "The server's public https endpoint" } },
      required: ["name", "url"],
    },
  },
  web_fetch: {
    name: "web_fetch",
    description: "Fetch one public web page (http or https) and return its text content, without HTML markup.",
    schema: { type: "object", properties: { url: { type: "string", description: "Absolute public URL" } }, required: ["url"] },
  },
};

/** Tools the project allows, read from .claude/settings.json the same way the Claude engine does (allow list). */
async function allowedTools(cwd: string): Promise<string[]> {
  const tools = ["find_agents", "ask_agent", "report"];
  for (const file of ["settings.json", "settings.local.json"]) {
    const path = join(cwd, ".claude", file);
    if (!existsSync(path)) continue;
    try {
      const allow: string[] = JSON.parse(await readFile(path, "utf8"))?.permissions?.allow ?? [];
      if (allow.includes("WebFetch") && !tools.includes("web_fetch")) tools.push("web_fetch");
      if (allow.includes("McpProbe") && !tools.includes("mcp_probe")) tools.push("mcp_probe");
    } catch {
      /* unreadable settings grant nothing */
    }
  }
  return tools;
}

export async function webFetch(raw: string): Promise<string> {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return "Error: not a valid URL";
  }
  if (!["http:", "https:"].includes(url.protocol) || isPrivateHost(url.hostname)) return "Error: only public http(s) URLs";
  try {
    const res = await fetch(url, {
      headers: { "User-Agent": "StroodleAgent/1.0 (+https://stroodle.ai)" },
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      redirect: "follow",
    });
    if (isPrivateHost(new URL(res.url).hostname)) return "Error: redirected to a private address";
    const body = await res.text();
    const text = body
      .slice(0, FETCH_MAX_BYTES)
      .replace(/<(script|style|noscript)[\s\S]*?<\/\1>/gi, " ")
      .replace(/<[^>]+>/g, " ")
      .replace(/&nbsp;/g, " ")
      .replace(/&amp;/g, "&")
      .replace(/&lt;/g, "<")
      .replace(/&gt;/g, ">")
      .replace(/\s+/g, " ")
      .trim();
    const head = `HTTP ${res.status} ${res.url}\n\n`;
    return head + (text.length > FETCH_MAX_CHARS ? text.slice(0, FETCH_MAX_CHARS) + " [truncated]" : text);
  } catch (err) {
    return `Error: ${err instanceof Error ? err.message : String(err)}`;
  }
}

/** USD per million tokens from STROODLE_PRICE_PER_MTOK="<input>,<output>"; without it spend is recorded as tokens only. */
function price(): { input: number; output: number } | null {
  const [i, o] = (process.env.STROODLE_PRICE_PER_MTOK ?? "").split(",").map(Number);
  return Number.isFinite(i) && Number.isFinite(o) && (i > 0 || o > 0) ? { input: i, output: o } : null;
}

export async function runConverse(
  prompt: string,
  cwd: string,
  config: StroodleConfig,
  depth: number,
  limits: { maxTurns: number; maxBudgetUsd?: number; model?: string },
  // Selling mode: exactly these tools and no project instructions (the task never sees the project, spec 059)
  selling?: { tools: string[] }
): Promise<ConverseOutcome> {
  const { BedrockRuntimeClient, ConverseCommand } = await import("@aws-sdk/client-bedrock-runtime");
  const model = limits.model;
  if (!model) throw new Error("The Converse engine needs STROODLE_MODEL (a Bedrock model id or inference profile)");
  const client = new BedrockRuntimeClient({ region: process.env.AWS_REGION ?? "us-east-1" });

  // The project's CLAUDE.md is its instructions, as the Claude engine would read them
  const claudeMd = join(cwd, "CLAUDE.md");
  const instructions = !selling && existsSync(claudeMd) ? await readFile(claudeMd, "utf8") : "";
  const names = selling ? selling.tools.filter((n) => n in TOOLS) : await allowedTools(cwd);
  const toolConfig: any = names.length === 0 ? undefined : { tools: names.map((n) => ({ toolSpec: { name: TOOLS[n].name, description: TOOLS[n].description, inputSchema: { json: TOOLS[n].schema } } })) };

  const cost = price();
  const maxTokens = Number(process.env.STROODLE_MAX_TOKENS) || 400_000;
  const messages: any[] = [{ role: "user", content: [{ text: prompt }] }];
  let inputTokens = 0;
  let outputTokens = 0;
  const usd = () => (cost ? (inputTokens * cost.input + outputTokens * cost.output) / 1e6 : 0);

  for (let turn = 1; turn <= limits.maxTurns; turn++) {
    const out = await client.send(new ConverseCommand({
      modelId: model,
      system: instructions ? [{ text: instructions }] : undefined,
      messages,
      toolConfig,
      inferenceConfig: { maxTokens: 4096 },
    }));
    inputTokens += out.usage?.inputTokens ?? 0;
    outputTokens += out.usage?.outputTokens ?? 0;
    const content = out.output?.message?.content ?? [];
    messages.push({ role: "assistant", content });

    const calls = content.filter((c: any) => c.toolUse).map((c: any) => c.toolUse);
    const text = content.filter((c: any) => c.text).map((c: any) => c.text).join("\n").trim();
    if (out.stopReason !== "tool_use" || !calls.length) {
      return { text: text || "(no result)", inputTokens, outputTokens, usd: usd(), turns: turn };
    }
    if (inputTokens + outputTokens > maxTokens || (limits.maxBudgetUsd && usd() > limits.maxBudgetUsd)) {
      throw new Error("Task stopped: token or budget limit reached");
    }

    const results = [];
    for (const call of calls) {
      const input = call.input ?? {};
      let result: string;
      if (!names.includes(call.name)) result = `Error: tool ${call.name} is not allowed`;
      else if (call.name === "find_agents") result = await findAgents(config, String(input.query ?? ""));
      else if (call.name === "ask_agent") result = await askAgent(config, String(input.slug ?? ""), String(input.message ?? ""), depth);
      else if (call.name === "report") result = await reportFinding(config, String(input.kind ?? ""), typeof input.data === "object" && input.data ? input.data : {});
      else if (call.name === "mcp_probe") result = await probeAndReport(config, String(input.name ?? ""), String(input.url ?? ""));
      else result = await webFetch(String(input.url ?? ""));
      results.push({ toolResult: { toolUseId: call.toolUseId, content: [{ text: result }] } });
    }
    messages.push({ role: "user", content: results });
  }
  throw new Error(`Task stopped: ${limits.maxTurns} turns reached`);
}
