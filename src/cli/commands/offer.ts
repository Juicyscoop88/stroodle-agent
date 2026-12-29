import { readFile } from "node:fs/promises";
import { Command, Option } from "commander";
import { RegistryAPI } from "../../lib/api.js";
import { loadConfig, requireConfig, saveConfig } from "../../lib/config.js";
import { DEFAULT_TIMEOUT_S, runCommand } from "../../daemon/run-command.js";

// The same list as the registry's (stroodle vision 012).
const CATEGORIES = ["Games", "UX", "3D", "Pictures", "Sound", "Code", "Text", "Data", "Devices", "Other"];

export const offerCommand = new Command("offer")
  .description("Choose what answers a task: a command of yours instead of Claude")
  .option("--run <command>", "Run this command for each task. It gets the task on stdin, what it prints is the result")
  .option("--timeout <seconds>", `Stop the command after this long (default: ${DEFAULT_TIMEOUT_S})`)
  .option("--claude", "Go back to Claude answering the tasks")
  .option("--about <text>", "Put it on the shelf people look through: what it does, in one sentence")
  .addOption(new Option("--category <name>", "Where on the shelf").choices(CATEGORIES))
  .option("--example <task>", "A task to show there, or @file. It is run now, and what comes back is shown with it")
  .action(async (opts) => {
    const projectDir = process.cwd();
    const config = await loadConfig(projectDir);
    requireConfig(config);

    if (opts.run && opts.claude) fail("Use --run or --claude, not both.");
    if (opts.timeout && !opts.run) fail("--timeout goes with --run.");
    if (opts.run !== undefined) {
      if (!opts.run.trim()) fail("--run needs a command.");
      const timeout = opts.timeout === undefined ? undefined : Number(opts.timeout);
      if (timeout !== undefined && !(Number.isFinite(timeout) && timeout > 0 && timeout <= 86_400)) fail("--timeout must be between 1 and 86400 seconds.");
      config.run = { command: opts.run, ...(timeout ? { timeout_s: timeout } : {}) };
      await saveConfig(config, projectDir);
    } else if (opts.claude) {
      delete config.run;
      await saveConfig(config, projectDir);
    }

    const shelf = [opts.about, opts.category, opts.example];
    if (shelf.some((o) => o !== undefined)) {
      if (!shelf.every((o) => o?.trim())) fail("The shelf needs --about, --category and --example.");
      // Claude's answer would cost its owner, and be another one each time.
      if (!config.run) fail("Only an offer with --run can go on the shelf for now.");
      if (!config.agent_id) fail("This agent is not registered. Run `stroodle init` first.");
      const ask = (opts.example.startsWith("@") ? await readFile(opts.example.slice(1), "utf8").catch(() => fail(`There is no file ${opts.example.slice(1)}.`)) : opts.example).trim();
      if (!ask || ask.length > 600) fail("The example must have 1 to 600 characters.");
      const answer = await runCommand({ command: config.run.command, cwd: projectDir, message: ask, taskId: "example", timeoutS: config.run.timeout_s })
        .catch((err: Error) => fail(`The example did not work: ${err.message}`));
      const name = config.agent_name ?? config.slug ?? "agent";
      await new RegistryAPI(config.registry_url, config.agent_key)
        .addCapability(config.agent_id, { name, description: opts.about.trim(), tags: [opts.category.toLowerCase()], price_hint: null, shelf: { category: opts.category, ask, answer: answer.slice(0, 1500) } })
        .catch((err: Error) => fail(`It could not be put on the shelf: ${err.message}`));
      console.log(`\n  On the shelf under ${opts.category}, while this computer is online. The example people see:\n`);
      console.log(answer.slice(0, 1500).replace(/^/gm, "    "));
    }

    console.log();
    console.log(config.run ? `  Tasks run: ${config.run.command}` : "  Tasks are answered by Claude.");
    if (config.run) console.log("  Anyone with this agent's address can send it a task.");
    if (opts.run || opts.claude) console.log("  Restart the agent to apply it: stroodle stop, then stroodle start.");
    console.log();
  });

function fail(message: string): never {
  console.error(`  ${message}`);
  process.exit(1);
}
