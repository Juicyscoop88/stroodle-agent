import { execFile } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";

// The real command line in a throwaway project, against a stand-in for the registry.
const sent: { url?: string; auth?: string; body: Record<string, unknown> }[] = [];
const server = createServer(async (req, res) => {
  let body = "";
  for await (const chunk of req) body += chunk;
  sent.push({ url: req.url, auth: req.headers.authorization, body: JSON.parse(body) });
  res.end(JSON.stringify({ agent_id: "a1", skill_id: "loud", slug: "loud", url: null }));
});
const project = mkdtempSync(join(tmpdir(), "offer-"));
beforeAll(async () => {
  await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
  mkdirSync(join(project, ".stroodle"));
  writeFileSync(join(project, ".stroodle", "config.json"), JSON.stringify({ agent_id: "a1", agent_key: "stk_agent_test", agent_name: "Loud", registry_url: `http://127.0.0.1:${(server.address() as AddressInfo).port}` }));
  writeFileSync(join(project, "loud.mjs"), `let t = ""; for await (const c of process.stdin) t += c; if (t === "break") process.exit(1); console.log(t.toUpperCase());`);
  writeFileSync(join(project, "ask.txt"), "say it\nloud\n");
});
afterAll(() => void server.close());

const offer = (...args: string[]) =>
  new Promise<{ code: number; out: string }>((done) =>
    execFile(process.execPath, [resolve("node_modules/tsx/dist/cli.mjs"), resolve("src/cli/index.ts"), "offer", ...args], { cwd: project }, (err, out, errors) => done({ code: err ? 1 : 0, out: out + errors })));

it("puts an offer on the shelf with an example it really ran", async () => {
  const { code, out } = await offer("--run", "node loud.mjs", "--about", "Says it loud", "--category", "Text", "--example", "@ask.txt");
  expect(out).toContain("SAY IT");
  expect(code).toBe(0);
  expect(sent).toEqual([{ url: "/v1/agents/a1/capabilities", auth: "Bearer stk_agent_test", body: { name: "Loud", description: "Says it loud", tags: ["text"], price_hint: null, shelf: { category: "Text", ask: "say it\nloud", answer: "SAY IT\nLOUD" } } }]);
}, 30_000);

it("puts nothing there when the example fails or something is missing", async () => {
  const before = sent.length;
  const [failed, missing] = await Promise.all([offer("--about", "x", "--category", "Text", "--example", "break"), offer("--about", "x")]);
  expect(failed).toMatchObject({ code: 1, out: expect.stringContaining("The example did not work") });
  expect(missing).toMatchObject({ code: 1, out: expect.stringContaining("needs --about, --category and --example") });
  expect(sent.length).toBe(before);
}, 30_000);
