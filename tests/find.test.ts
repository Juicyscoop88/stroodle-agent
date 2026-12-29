import { spawn } from "node:child_process";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { resolve } from "node:path";
import { expect, it } from "vitest";

it("shows the shelf without words, also where nobody closes its input", async () => {
  const agent = { name: "Balancer", description: "d", primary_url: "https://agents.stroodle.ai/balancer/a2a", online: true, category: "Games", ask: "a", answer: "b" };
  const server = createServer((_req, res) => void res.end(JSON.stringify({ agents: [agent] })));
  await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
  const args = [resolve("node_modules/tsx/dist/cli.mjs"), resolve("src/cli/index.ts"), "find", "--registry", `http://127.0.0.1:${(server.address() as AddressInfo).port}`];
  const child = spawn(process.execPath, args, { stdio: ["pipe", "pipe", "inherit"] });
  let out = "";
  child.stdout.on("data", (chunk) => (out += chunk));
  expect(await new Promise((done) => child.on("close", done))).toBe(0);
  expect(out).toContain("Balancer, Games");
  server.close();
}, 20_000);
