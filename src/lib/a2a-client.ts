import { randomUUID } from "node:crypto";
import { z } from "zod";

// Calling any agent by its address, for a person or a program such as Tandem (stroodle vision 012). The open A2A protocol
// 0.3 as JSON over HTTP, and only what a message needs: its card, message/send, and tasks/get until the answer is there.

export interface FoundAgent {
  name: string;
  address: string;
  description: string;
  online: boolean | null;
  // On the shelf only: where it stands, and one real task with what came back.
  category?: string;
  example?: { ask: string; answer: string };
}

const CARD = "/.well-known/agent-card.json";
const REPLY_LIMIT = 1024 * 1024;
const TEXT_LIMIT = 40_000;
const NAME_LIMIT = 60;

// What went wrong, in words the person who asked reads.
export class RemoteError extends Error {}

const local = (url: URL) => ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);

// The address as people paste it: with or without https, the agent's card or its endpoint. Always https, so nobody on the
// way reads it; http only on this computer itself.
export const remoteAddress = (typed: string): string | undefined => {
  const text = typed.trim();
  if (!text) return undefined;
  try {
    const url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(text) ? text : `https://${text}`);
    if (url.username || url.password || !(url.protocol === "https:" || (url.protocol === "http:" && local(url)))) return undefined;
    const path = url.pathname.replace(CARD, "").replace(/\/a2a\/?$/, "").replace(/\/+$/, "");
    const address = url.origin + path;
    // Nothing a shell could read as more than an address: programs hand it over on a command line.
    return /^https?:\/\/[\w.:[\]/~-]+$/.test(address) ? address : undefined;
  } catch {
    return undefined;
  }
};

const cardShape = z.object({ name: z.string().trim().min(1), url: z.string(), description: z.string().optional(), preferredTransport: z.string().optional() });
const part = z.object({ kind: z.string(), text: z.string().optional() });
const messageShape = z.object({ kind: z.literal("message"), parts: z.array(part) });
const taskShape = z.object({
  kind: z.literal("task").optional(),
  id: z.string(),
  status: z.object({ state: z.string(), message: z.object({ parts: z.array(part) }).nullish() }),
  artifacts: z.array(z.object({ parts: z.array(part) })).nullish(),
});
const answerShape = z.object({ result: z.unknown().optional(), error: z.object({ message: z.string() }).optional() });

const json = async (url: string, init: RequestInit & { signal: AbortSignal }): Promise<unknown> => {
  // Never followed elsewhere: what it sends goes to the address the person was shown.
  const res = await fetch(url, { ...init, redirect: "error" });
  if (res.status === 429) throw new RemoteError("It gets too many messages right now. Try again in a minute.");
  if (res.status === 401 || res.status === 403) throw new RemoteError("It answers only people it knows.");
  if (res.status === 402) throw new RemoteError("It wants to be paid, which is not possible from here yet.");
  if (!res.ok || !res.body) throw new RemoteError("There is no agent at this address.");
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
    if ((size += chunk.length) > REPLY_LIMIT) throw new RemoteError("Its answer is too long.");
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
};

// What anything thrown here says to a person. The network's own words stay out of the chat.
export const remoteProblem = (error: unknown) => (error instanceof RemoteError ? error.message : "It could not be reached.");

const cardOf = async (address: string, signal: AbortSignal) => {
  const card = cardShape.safeParse(await json(address + CARD, { signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]) }));
  if (!card.success || (card.data.preferredTransport ?? "JSONRPC") !== "JSONRPC") throw new RemoteError("This agent cannot be reached this way.");
  const { name, url } = card.data;
  const endpoint = URL.canParse(url) ? new URL(url) : undefined;
  // A card cannot send its reader's words to this computer or in the open.
  const safe = endpoint && (endpoint.protocol === "https:" ? !local(endpoint) : endpoint.protocol === "http:" && local(endpoint) && local(new URL(address)));
  if (!safe) throw new RemoteError("This agent cannot be reached this way.");
  return { name: name.slice(0, NAME_LIMIT), description: (card.data.description ?? "").slice(0, 300), endpoint: endpoint.href };
};

export const lookUpAgent = async (typed: string): Promise<FoundAgent> => {
  const address = remoteAddress(typed);
  if (!address) throw new RemoteError("This is not an agent’s address.");
  const { name, description } = await cardOf(address, new AbortController().signal);
  return { name, address, description, online: null };
};

const resultsShape = z.object({
  results: z.array(z.object({ name: z.string(), description: z.string().nullish(), primary_url: z.string().nullish(), online: z.boolean().nullish(), price_usd: z.union([z.string(), z.number()]).nullish() })),
});
// The agents on the registry that can be called right away: with an address, and free.
export const findAgentsFor = async (query: string, registry: string, limit = 5): Promise<FoundAgent[]> => {
  const url = new URL("/v1/search", registry);
  url.search = new URLSearchParams({ q: query, limit: String(limit), source: "runtime" }).toString();
  const { results } = resultsShape.parse(await json(url.href, { signal: AbortSignal.timeout(20_000) }));
  return results.flatMap((r) => {
    const address = r.primary_url ? remoteAddress(r.primary_url) : undefined;
    return address && !Number(r.price_usd ?? 0) ? [{ name: r.name.slice(0, NAME_LIMIT), address, description: (r.description ?? "").slice(0, 300), online: r.online ?? null }] : [];
  });
};

const shelfShape = z.object({
  agents: z.array(z.object({ name: z.string(), description: z.string(), primary_url: z.string(), online: z.boolean(), category: z.string(), ask: z.string(), answer: z.string() })),
});
// What people offer, for someone who does not know what to look for.
export const shelfOf = async (registry: string): Promise<FoundAgent[]> => {
  const { agents } = await json(new URL("/v1/shelf", registry).href, { signal: AbortSignal.timeout(20_000) })
    .then((said) => shelfShape.parse(said))
    .catch(() => {
      throw new RemoteError("What people offer can’t be shown right now. You can still search.");
    });
  return agents.flatMap((a) => {
    const address = remoteAddress(a.primary_url);
    return address ? [{ name: a.name.slice(0, NAME_LIMIT), address, description: a.description.slice(0, 300), online: a.online, category: a.category.slice(0, 30), example: { ask: a.ask.slice(0, 600), answer: a.answer.slice(0, 1500) } }] : [];
  });
};

const textOf = (parts: z.infer<typeof part>[] | undefined) => (parts ?? []).flatMap((p) => (p.kind === "text" && p.text ? [p.text] : [])).join("\n\n");

export interface Patience {
  // Between two looks at a task that takes longer.
  pollMs: number;
  // How long a task may wait until its computer takes it, and how long until it is done.
  takenMs: number;
  doneMs: number;
}
const PATIENCE: Patience = { pollMs: 2000, takenMs: 2 * 60_000, doneMs: 20 * 60_000 };

const wait = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    const stop = () => {
      clearTimeout(timer);
      reject(signal.reason as Error);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", stop);
      resolve();
    }, ms);
    if (signal.aborted) stop();
    else signal.addEventListener("abort", stop, { once: true });
  });

// One message there, its answer back.
export const askRemote = async (address: string, text: string, signal: AbortSignal, patience: Patience = PATIENCE): Promise<string> => {
  const { endpoint } = await cardOf(address, signal);
  const call = async (method: string, params: object) => {
    const body = JSON.stringify({ jsonrpc: "2.0", id: randomUUID(), method, params });
    const said = answerShape.parse(await json(endpoint, { method: "POST", headers: { "Content-Type": "application/json" }, body, signal: AbortSignal.any([signal, AbortSignal.timeout(60_000)]) }));
    if (said.error) throw new RemoteError("It refused the message.");
    return said.result;
  };
  const answer = (words: string) => {
    if (!words.trim()) throw new RemoteError("It answered without any text.");
    return words.length > TEXT_LIMIT ? `${words.slice(0, TEXT_LIMIT)}…` : words;
  };
  const from = Date.now();
  let result = await call("message/send", { message: { kind: "message", role: "user", messageId: randomUUID(), parts: [{ kind: "text", text }] } });
  for (;;) {
    const direct = messageShape.safeParse(result);
    if (direct.success) return answer(textOf(direct.data.parts));
    const task = taskShape.parse(result);
    const { state, message } = task.status;
    if (state === "completed") return answer(task.artifacts?.map((a) => textOf(a.parts)).filter(Boolean).join("\n\n") || textOf(message?.parts));
    // It asks back: its words are the answer, and the next message is a new one.
    if (state === "input-required") return answer(textOf(message?.parts));
    if (state !== "submitted" && state !== "working") throw new RemoteError(state === "auth-required" ? "It answers only people it knows." : "It could not do this.");
    const waited = Date.now() - from;
    if (state === "submitted" && waited > patience.takenMs) throw new RemoteError("Nobody took the message there. That computer may be off.");
    if (waited > patience.doneMs) throw new RemoteError("It took too long.");
    await wait(patience.pollMs, signal);
    result = await call("tasks/get", { id: task.id });
  }
};
