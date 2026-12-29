import { Command } from "commander";
import { loadConfig, requireConfig, saveConfig } from "../../lib/config.js";
import { DEFAULT_TIMEOUT_S } from "../../daemon/run-command.js";

export const offerCommand = new Command("offer")
  .description("Choose what answers a task: a command of yours instead of Claude")
  .option("--run <command>", "Run this command for each task. It gets the task on stdin, what it prints is the result")
  .option("--timeout <seconds>", `Stop the command after this long (default: ${DEFAULT_TIMEOUT_S})`)
  .option("--claude", "Go back to Claude answering the tasks")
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
