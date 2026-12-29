import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { askRemote, findAgentsFor, shelfOf, lookUpAgent, remoteAddress } from "../src/lib/a2a-client.js";

// Calling an agent by its address. The other side here is a stand-in on this computer.

const servers: Server[] = [];
afterEach(() => servers.splice(0).forEach((s) => (s.closeAllConnections(), s.close())));

type Rpc = { method: string; params: Record<string, unknown> };
const remote = async (answer: (rpc: Rpc) => unknown, card: (base: string) => object = (base) => ({ name: "Petr's computer", url: `${base}/a2a` })) => {
  const heard: Rpc[] = [];
  const server = createServer((req, res) => {
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/petr`;
    if (req.url === "/petr/.well-known/agent-card.json") return void res.end(JSON.stringify(card(base)));
    if (req.url !== "/petr/a2a") return void res.writeHead(404).end();
    let body = "";
    req.on("data", (d) => (body += d)).on("end", () => {
      const rpc = JSON.parse(body) as Rpc;
      heard.push(rpc);
      res.end(JSON.stringify({ jsonrpc: "2.0", id: 1, result: answer(rpc) }));
    });
  });
  servers.push(server);
  await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/petr`, heard };
};
const task = (state: string, text?: string) => ({ kind: "task", id: "t1", status: { state }, ...(text ? { artifacts: [{ artifactId: "a", parts: [{ kind: "text", text }] }] } : {}) });
const quick = { pollMs: 10, takenMs: 80, doneMs: 300 };
const never = new AbortController().signal;

describe("the address of an agent", () => {
  it("is taken as people paste it, and only where nobody on the way can read what is sent", () => {
    for (const typed of ["agents.stroodle.ai/petr", " https://agents.stroodle.ai/petr/ ", "https://agents.stroodle.ai/petr/a2a", "https://agents.stroodle.ai/petr/.well-known/agent-card.json"])
      expect(remoteAddress(typed)).toBe("https://agents.stroodle.ai/petr");
    for (const typed of ["", "http://example.com/petr", "file:///etc/passwd", "https://me:secret@example.com", "not an address", "https://example.com/a&calc", "https://example.com/%PATH%"]) expect(remoteAddress(typed)).toBeUndefined();
  });

  it("says who is there, or why it cannot be added", async () => {
    const { url } = await remote(() => undefined);
    expect(await lookUpAgent(url)).toEqual({ address: url, name: "Petr's computer", description: "", online: null });
    await expect(lookUpAgent(url.replace("/petr", "/anna"))).rejects.toThrow("There is no agent at this address.");
    await expect(lookUpAgent("http://example.com")).rejects.toThrow("This is not an agent’s address.");
  });

  it("refuses a card that sends the words on in the open", async () => {
    const { url } = await remote(() => undefined, () => ({ name: "x", url: "http://example.com/a2a" }));
    await expect(lookUpAgent(url)).rejects.toThrow("This agent cannot be reached this way.");
  });
});

describe("a message to it", () => {
  it("sends the words alone and brings the answer back", async () => {
    const { url, heard } = await remote(() => task("completed", "HELLO"));
    expect(await askRemote(url, "hello", never, quick)).toBe("HELLO");
    expect(heard).toHaveLength(1);
    expect(heard[0]!.params).toEqual({ message: { kind: "message", role: "user", messageId: expect.any(String) as string, parts: [{ kind: "text", text: "hello" }] } });
  });

  it("waits for a task that takes longer, and takes an answer without a task", async () => {
    let looks = 0;
    const slow = await remote((rpc) => (rpc.method === "message/send" ? task("submitted") : ++looks < 3 ? task("working") : task("completed", "done")));
    expect(await askRemote(slow.url, "x", never, quick)).toBe("done");
    const direct = await remote(() => ({ kind: "message", role: "agent", messageId: "m", parts: [{ kind: "text", text: "hi" }] }));
    expect(await askRemote(direct.url, "x", never, quick)).toBe("hi");
  });

  it("says when that computer is off, when it could not do it and when it takes too long", async () => {
    await expect(askRemote((await remote(() => task("submitted"))).url, "x", never, quick)).rejects.toThrow("may be off");
    await expect(askRemote((await remote(() => task("failed", "Error: C:/Users/petr"))).url, "x", never, quick)).rejects.toThrow("It could not do this.");
    await expect(askRemote((await remote(() => task("working"))).url, "x", never, quick)).rejects.toThrow("too long");
  });

  it("stops when its owner stops it", async () => {
    const { url } = await remote(() => task("working"));
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 40);
    await expect(askRemote(url, "x", controller.signal, { ...quick, doneMs: 5000 })).rejects.toThrow();
  });
});

describe("finding one", () => {
  it("lists the agents that can be called right away: with an address, and free", async () => {
    const asked: string[] = [];
    const server = createServer((req, res) => {
      asked.push(req.url!);
      const agent = (name: string, more: object) => ({ name, description: "d", primary_url: `https://agents.stroodle.ai/${name}/a2a`, online: false, price_usd: null, ...more });
      res.end(JSON.stringify({ results: [agent("a", {}), agent("paid", { price_usd: "0.50" }), agent("nowhere", { primary_url: null }), agent("odd", { primary_url: "stroodle://session/1" })] }));
    });
    servers.push(server);
    await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
    const found = await findAgentsFor("draw a boat", `http://127.0.0.1:${(server.address() as AddressInfo).port}`);
    expect(found).toEqual([{ name: "a", address: "https://agents.stroodle.ai/a", description: "d", online: false }]);
    expect(asked).toEqual(["/v1/search?q=draw+a+boat&limit=5&source=runtime"]);
  });

  it("shows the shelf, each with its example, and nothing without a real address", async () => {
    const server = createServer((req, res) => {
      const agent = { name: "Balancer", description: "d", primary_url: "https://agents.stroodle.ai/balancer/a2a", online: true, category: "Games", ask: "Knight", answer: "Too strong" };
      res.statusCode = req.url === "/v1/shelf" ? 200 : 404;
      res.end(JSON.stringify({ agents: [agent, { ...agent, primary_url: "javascript:alert(1)" }] }));
    });
    servers.push(server);
    await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
    expect(await shelfOf(`http://127.0.0.1:${(server.address() as AddressInfo).port}`)).toEqual([
      { name: "Balancer", address: "https://agents.stroodle.ai/balancer", description: "d", online: true, category: "Games", example: { ask: "Knight", answer: "Too strong" } },
    ]);
  });
});
