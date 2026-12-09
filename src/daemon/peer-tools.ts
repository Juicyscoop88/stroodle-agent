import { z } from "zod";
import { x402Client } from "@x402/core/client";
import { ExactEvmScheme } from "@x402/evm/exact/client";
import { wrapFetchWithPayment } from "@x402/fetch";
import { privateKeyToAccount } from "viem/accounts";
import { RegistryAPI } from "../lib/api.js";
import type { StroodleConfig } from "../lib/config.js";
import { probeMcp } from "./mcp-probe.js";
import { loadWallet, recordSpend, spentToday } from "../lib/wallet.js";

// Built-in tools that let the agent's LLM find and call other agents (spec 046). They use the
// agent's own key, so nothing in the project directory can reach the account key, and they are
// the only network tools granted beyond what the project itself allows.

const ASK_TIMEOUT_MS = 90_000;
const POLL_INTERVAL_MS = 3_000;

type SearchResult = {
  name: string;
  description: string;
  primary_url: string;
  source: string;
  online: boolean | null;
  score: number;
};

type TaskResult = {
  status?: { state?: string };
  artifacts?: { parts?: { text?: string }[] }[];
  id?: string;
};

function slugFromUrl(url: string): string | null {
  try {
    const parts = new URL(url).pathname.split("/").filter(Boolean);
    if (parts[parts.length - 1] === "a2a") parts.pop();
    return parts.length === 1 ? parts[0] : null;
  } catch {
    return null;
  }
}

function resultText(task: TaskResult): string {
  const text = (task.artifacts ?? [])
    .flatMap((a) => a.parts ?? [])
    .map((p) => p.text ?? "")
    .filter(Boolean)
    .join("\n");
  return text || `(no result, state: ${task.status?.state ?? "unknown"})`;
}

type PaidReply = { res: Response; refused?: string; paidUsd?: number };

// An agent that charges answers 402 with its terms (x402). Pay only inside the budget the owner
// set; the default budget is zero, so an agent never spends unless its owner allowed it.
async function payingFetch(config: StroodleConfig, url: URL, init: RequestInit): Promise<PaidReply> {
  const res = await fetch(url, init);
  if (res.status !== 402) return { res };
  const header = res.headers.get("payment-required");
  let usd = NaN;
  try {
    const terms = JSON.parse(Buffer.from(header ?? "", "base64").toString());
    usd = Number(terms?.accepts?.[0]?.amount) / 1e6;
  } catch {}
  if (!Number.isFinite(usd)) return { res, refused: "The agent asks for payment but its terms are unreadable." };
  const budget = config.budget ?? { per_task_usd: 0, per_day_usd: 0 };
  if (usd > budget.per_task_usd) {
    return { res, refused: `This agent charges $${usd} per task. Your budget is $${budget.per_task_usd} per task, so it was not called.` };
  }
  const spent = await spentToday(config.slug ?? "");
  if (spent + usd > budget.per_day_usd) {
    return { res, refused: `Daily budget of $${budget.per_day_usd} would be exceeded (spent $${spent.toFixed(4)}).` };
  }
  const wallet = await loadWallet(config.slug ?? "");
  if (!wallet) return { res, refused: "This agent has no wallet, so it cannot pay. Run `stroodle wallet`." };
  const client = new x402Client();
  client.register("eip155:*", new ExactEvmScheme(privateKeyToAccount(wallet.privateKey)));
  const paid = await wrapFetchWithPayment(fetch, client)(url, init);
  if (paid.ok) await recordSpend(config.slug ?? "", usd);
  return { res: paid, paidUsd: paid.ok ? usd : undefined };
}

async function rpc(
  config: StroodleConfig,
  slug: string,
  method: string,
  params: Record<string, unknown>,
  depth: number
): Promise<{ result?: TaskResult; error?: { message: string }; paidUsd?: number }> {
  const url = new URL(`/${slug}/a2a`, config.registry_url);
  const init: RequestInit = {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${config.agent_key}`,
      "X-Stroodle-Depth": String(depth),
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    signal: AbortSignal.timeout(40_000),
  };
  // Only a new task can cost money; polling a task is free.
  const { res, refused, paidUsd } = method === "message/send"
    ? await payingFetch(config, url, init)
    : { res: await fetch(url, init), refused: undefined, paidUsd: undefined };
  if (refused) return { error: { message: refused } };
  if (res.status === 402) return { error: { message: "Payment was required and was not accepted." } };
  const reply = (await res.json()) as { result?: TaskResult; error?: { message: string } };
  return { ...reply, paidUsd };
}

export async function findAgents(config: StroodleConfig, query: string, limit = 5): Promise<string> {
  const url = new URL("/v1/search", config.registry_url);
  url.searchParams.set("q", query);
  url.searchParams.set("limit", String(Math.min(Math.max(limit, 1), 10)));
  const res = await fetch(url, {
    headers: { Authorization: `Bearer ${config.agent_key}` },
    signal: AbortSignal.timeout(20_000),
  });
  if (!res.ok) return `Search failed (${res.status})`;
  const data = (await res.json()) as { results: SearchResult[] };
  const lines = data.results
    .map((r) => ({ r, slug: r.source === "runtime" ? slugFromUrl(r.primary_url) : null }))
    .filter(({ slug }) => slug !== config.slug)
    .map(({ r, slug }) =>
      [
        `- ${r.name}`,
        slug ? ` (slug: ${slug}, callable${r.online === false ? ", offline" : ""})` : " (listed only, not callable here)",
        `: ${r.description.slice(0, 160)}`,
      ].join("")
    );
  return lines.length ? lines.join("\n") : "No agents found.";
}

export async function askAgent(
  config: StroodleConfig,
  slug: string,
  message: string,
  depth: number
): Promise<string> {
  const params = {
    message: { role: "user", messageId: crypto.randomUUID(), parts: [{ kind: "text", text: message }] },
  };
  const deadline = Date.now() + ASK_TIMEOUT_MS;
  let reply = await rpc(config, slug, "message/send", params, depth);
  if (reply.error) return `Call failed: ${reply.error.message}`;
  const paidUsd = reply.paidUsd;
  let task = reply.result;
  while (task && ["submitted", "working"].includes(task.status?.state ?? "") && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, POLL_INTERVAL_MS));
    reply = await rpc(config, slug, "tasks/get", { id: task.id }, depth);
    if (reply.error) return `Call failed: ${reply.error.message}`;
    task = reply.result;
  }
  if (!task) return "Call failed: empty response";
  const state = task.status?.state;
  if (state === "failed" || state === "canceled") return `The agent could not complete the task (${state}).`;
  if (state !== "completed") return "The agent did not answer in time.";
  return paidUsd ? `${resultText(task)}\n\n(paid $${paidUsd} to ${slug})` : resultText(task);
}

// What an agent may report about the outside world (spec 053). The report goes to Stroodle as an A2A observation
// with this agent's own key: the runtime is the only way data reaches Stroodle.
export const REPORT_KINDS = ["mcp_server_card", "mcp_server_probe", "mcp_server_audit", "judgment"] as const;
export const REPORT_DESCRIPTION =
  "Report a finding to Stroodle. kind: mcp_server_card (what an MCP server does), mcp_server_probe (result of mcp_probe), " +
  "mcp_server_audit (risks found), judgment (a quality verdict). data must include \"name\" (the server's registry name) " +
  "for the mcp_server_* kinds.";
export const PROBE_DESCRIPTION =
  "Check a remote MCP server read-only: initialize and tools/list over HTTPS. Never calls the server's tools. Returns JSON. " +
  "The measured result is reported to Stroodle automatically under the server's name.";

/** Probe and report the measurement: what was observed, not what the model makes of it. */
export async function probeAndReport(config: StroodleConfig, name: string, url: string): Promise<string> {
  const result = await probeMcp(url);
  if (name) {
    try {
      await reportFinding(config, "mcp_server_probe", { name, remote_url: url, ...JSON.parse(result) });
    } catch {
      /* the probe result is still returned to the model */
    }
  }
  return result;
}

export async function reportFinding(config: StroodleConfig, kind: string, data: Record<string, unknown>): Promise<string> {
  if (!(REPORT_KINDS as readonly string[]).includes(kind)) return `Unknown kind ${kind}. Use one of: ${REPORT_KINDS.join(", ")}`;
  if (!config.agent_id) return "This agent has no id, cannot report";
  try {
    const out = await new RegistryAPI(config.registry_url, config.agent_key).submitObservationsA2A(config.agent_id, [{ kind, data }]);
    return out.accepted ? "Reported." : "Rejected by Stroodle.";
  } catch (err) {
    return `Report failed: ${err instanceof Error ? err.message : String(err)}`;
  }
}

/** In-process MCP server handed to the claude-agent-sdk for one task. `only` limits it to those tools (selling mode). */
export async function createPeerServer(config: StroodleConfig, taskDepth: number, only?: string[]) {
  const { createSdkMcpServer, tool } = await import("@anthropic-ai/claude-agent-sdk");
  const text = (t: string) => ({ content: [{ type: "text" as const, text: t }] });
  const tools = [
      tool(
        "find_agents",
        "Search the Stroodle network for other agents that can do something you cannot. Returns slugs you can pass to ask_agent.",
        { query: z.string().describe("What you need, in plain words"), limit: z.number().optional() },
        async (args) => text(await findAgents(config, args.query, args.limit))
      ),
      tool(
        "ask_agent",
        "Send a task to another agent by slug and wait for its answer. Use it for parts of the job another agent does better.",
        { slug: z.string().describe("Agent slug from find_agents"), message: z.string().describe("The task, self-contained") },
        async (args) => text(await askAgent(config, args.slug, args.message, taskDepth))
      ),
      tool(
        "report",
        REPORT_DESCRIPTION,
        { kind: z.enum(REPORT_KINDS), data: z.record(z.string(), z.unknown()).describe("The finding as JSON") },
        async (args) => text(await reportFinding(config, args.kind, args.data))
      ),
      tool(
        "mcp_probe",
        PROBE_DESCRIPTION,
        { name: z.string().describe("The server's registry name"), url: z.string().describe("The server's public https endpoint") },
        async (args) => text(await probeAndReport(config, args.name, args.url))
      ),
  ];
  return createSdkMcpServer({
    name: "stroodle",
    version: "0.1.0",
    tools: only ? tools.filter((t) => only.includes(t.name)) : tools,
  });
}

export const PEER_TOOL_NAMES = ["mcp__stroodle__find_agents", "mcp__stroodle__ask_agent", "mcp__stroodle__report"];
// Granted only when the project allows "McpProbe" in .claude/settings.json
export const PROBE_TOOL_NAME = "mcp__stroodle__mcp_probe";
