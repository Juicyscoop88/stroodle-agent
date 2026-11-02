import { isIP } from "node:net";

// Read-only check of a remote MCP server (spec 053): initialize and tools/list over streamable HTTP, nothing else.
// No tool of the probed server is ever called.

const PROBE_TIMEOUT_MS = 15_000;

export function isPrivateHost(host: string): boolean {
  const h = host.toLowerCase().replace(/^\[|\]$/g, "");
  if (h === "localhost" || h.endsWith(".local") || h.endsWith(".internal")) return true;
  if (isIP(h) === 4) {
    const [a, b] = h.split(".").map(Number);
    return a === 10 || a === 127 || a === 0 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
  }
  if (isIP(h) === 6) return h === "::1" || h.startsWith("fc") || h.startsWith("fd") || h.startsWith("fe80");
  return false;
}

type RpcReply = { status: number; session?: string; body?: any; error?: string };

/** One JSON-RPC call; the answer comes as JSON or as server-sent events. */
async function rpc(url: string, method: string, params: unknown, id: number | null, session?: string): Promise<RpcReply> {
  const res = await fetch(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      "MCP-Protocol-Version": "2025-06-18",
      "User-Agent": "StroodleProbe/1.0 (+https://stroodle.ai)",
      ...(session ? { "Mcp-Session-Id": session } : {}),
    },
    body: JSON.stringify(id === null ? { jsonrpc: "2.0", method, params } : { jsonrpc: "2.0", id, method, params }),
    signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
  });
  const reply: RpcReply = { status: res.status, session: res.headers.get("mcp-session-id") ?? session };
  if (id === null) return reply;
  const text = (await res.text()).slice(0, 500_000);
  const json = (res.headers.get("content-type") ?? "").includes("text/event-stream")
    ? text.split("\n").filter((l) => l.startsWith("data:")).map((l) => l.slice(5).trim()).reverse().find((l) => l.includes('"id"'))
    : text;
  try {
    reply.body = JSON.parse(json ?? "");
  } catch {
    reply.error = `HTTP ${res.status}, not JSON-RPC`;
  }
  return reply;
}

export async function probeMcp(raw: string): Promise<string> {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return JSON.stringify({ reachable: false, error: "not a valid URL" });
  }
  if (url.protocol !== "https:" || isPrivateHost(url.hostname)) {
    return JSON.stringify({ reachable: false, error: "only public https URLs" });
  }
  const started = Date.now();
  try {
    const init = await rpc(url.href, "initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "stroodle-probe", version: "1.0" },
    }, 1);
    const latencyMs = Date.now() - started;
    if (init.status === 401 || init.status === 403) {
      return JSON.stringify({ reachable: true, auth_required: true, http_status: init.status, latency_ms: latencyMs });
    }
    if (!init.body?.result) {
      return JSON.stringify({ reachable: init.status < 500, http_status: init.status, latency_ms: latencyMs, error: init.error ?? init.body?.error?.message ?? "no initialize result" });
    }
    await rpc(url.href, "notifications/initialized", {}, null, init.session).catch(() => undefined);
    const list = await rpc(url.href, "tools/list", {}, 2, init.session);
    const tools = (list.body?.result?.tools ?? []).slice(0, 200).map((t: any) => ({
      name: String(t.name ?? ""),
      description: String(t.description ?? "").slice(0, 1500),
    }));
    const result = init.body.result;
    return JSON.stringify({
      reachable: true,
      latency_ms: latencyMs,
      protocol_version: result.protocolVersion ?? null,
      server_info: result.serverInfo ?? null,
      instructions: typeof result.instructions === "string" ? result.instructions.slice(0, 3000) : null,
      tools_auth_required: list.status === 401 || list.status === 403,
      tool_count: tools.length,
      tools,
    });
  } catch (err) {
    return JSON.stringify({ reachable: false, latency_ms: Date.now() - started, error: err instanceof Error ? err.message : String(err) });
  }
}
