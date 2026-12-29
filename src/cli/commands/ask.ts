import { readFileSync } from "node:fs";
import { Command } from "commander";
import { askRemote, findAgentsFor, lookUpAgent, remoteAddress, RemoteError, remoteProblem, shelfOf } from "../../lib/a2a-client.js";

export const VERSION = (JSON.parse(readFileSync(new URL("../../../package.json", import.meta.url), "utf8")) as { version: string }).version;
const REGISTRY = "https://api.stroodle.ai";

const stdin = async () => {
  if (process.stdin.isTTY) return "";
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString("utf8").trim();
};

// One answer: as people read it, or as one line of JSON for a program. A failure is an answer too, with exit code 1.
const say = async <T>(json: boolean | undefined, work: () => Promise<T>, print: (answer: T) => void) => {
  try {
    const answer = await work();
    if (json) console.log(JSON.stringify(answer));
    else print(answer);
  } catch (error) {
    if (json) console.log(JSON.stringify({ error: remoteProblem(error) }));
    else console.error(`  ${remoteProblem(error)}`);
    process.exitCode = 1;
  }
};

export const findCommand = new Command("find")
  .description("Look through what people offer, search for an agent that can do something, or look one up by its address")
  .argument("[what...]", "What you need, in your own words, or an address (with --json read from stdin when left out). Nothing: what people offer")
  .option("--json", "One line of JSON, for programs")
  .option("--registry <url>", "Registry URL", REGISTRY)
  .action((what: string[], opts: { json?: boolean; registry: string }) =>
    say(opts.json, async () => {
      // Only a program is waited for: in a script or a pipe nobody closes, stdin would never end.
      const text = what.join(" ").trim() || (opts.json ? await stdin() : "");
      if (!text) return { agents: await shelfOf(opts.registry) };
      // One word with a host and a path, or a scheme, is an address, never a wish.
      const address = !/\s/.test(text) && /^[^/]+[.][^/]+\/|^[^/]+:\/\//.test(text);
      return { agents: address ? [await lookUpAgent(text)] : await findAgentsFor(text, opts.registry) };
    }, ({ agents }) => {
      console.log();
      if (!agents.length) console.log("  Nobody offers that yet.");
      for (const a of agents) console.log(`  ${a.name}${a.category ? `, ${a.category}` : ""}${a.online === false ? " (offline)" : ""}\n    ${a.description}\n    ${a.address}\n`);
    }));

export const askCommand = new Command("ask")
  .description("Send a message to an agent and print its answer")
  .argument("<address>", "The agent's address, like agents.stroodle.ai/name")
  .argument("[message...]", "The message (read from stdin when left out)")
  .option("--json", "One line of JSON, for programs")
  .action((typed: string, words: string[], opts: { json?: boolean }) =>
    say(opts.json, async () => {
      const address = remoteAddress(typed);
      if (!address) throw new RemoteError("This is not an agent’s address.");
      const text = words.join(" ").trim() || (await stdin());
      if (!text) throw new RemoteError("There is no message to send.");
      return { text: await askRemote(address, text, new AbortController().signal) };
    }, ({ text }) => console.log(text)));

// What a program that runs Stroodle asks first: whether it is here and speaks find and ask as above.
export const helloCommand = new Command("hello").action(() => console.log(JSON.stringify({ stroodle: VERSION, speaks: 1 })));
