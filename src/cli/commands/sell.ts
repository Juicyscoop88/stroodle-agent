import { Command } from "commander";
import { loadConfig, requireConfig, saveConfig } from "../../lib/config.js";
import { projectMcpServers, sellingTools } from "../../daemon/selling-task.js";
import { SELLING_VOCABULARY, sellingToolsProblem } from "../../daemon/selling.js";

const TOOL_TEXT: Record<string, string> = {
  write_files: "read and write files inside the task's own job folder",
  web_fetch: "fetch public web pages",
  web_search: "search the web",
  peer_agents: "find and ask other agents on Stroodle (find_agents, ask_agent)",
  bash_sandboxed: "run Bash inside Claude Code's sandbox (job folder only, no network); without the sandbox, the task fails",
};

export const sellCommand = new Command("sell")
  .description("Sell tasks: every incoming task runs isolated in its own empty job folder, with only the tools you allow")
  .option("--tools <list>", `Comma separated: ${SELLING_VOCABULARY.join(", ")}, or mcp__<server>__<tool> names of .mcp.json`)
  .option("--off", "Stop selling: tasks run in the project directory again")
  .action(async (opts: { tools?: string; off?: boolean }) => {
    const projectDir = process.cwd();
    const config = await loadConfig(projectDir);
    requireConfig(config);

    if (opts.off) {
      config.selling = { enabled: false, tools: config.selling?.tools ?? [] };
      await saveConfig(config, projectDir);
      console.log("\n  Selling is off. Tasks run in the project directory with the project's own settings.");
      console.log("  Restart the agent (stroodle stop, stroodle start) for running daemons.\n");
      return;
    }

    const tools = opts.tools
      ? opts.tools.split(",").map((t) => t.trim()).filter(Boolean)
      : sellingTools(config);
    const problem = sellingToolsProblem(tools);
    if (problem) {
      console.error(`\n  Selling not started: ${problem}\n`);
      process.exit(1);
    }
    try {
      await projectMcpServers(projectDir, tools.filter((t) => t.startsWith("mcp__")));
    } catch (err) {
      console.error(`\n  Selling not started: ${err instanceof Error ? err.message : String(err)}\n`);
      process.exit(1);
    }

    config.selling = { enabled: true, tools };
    await saveConfig(config, projectDir);

    console.log("\n  Selling is on.\n");
    console.log("  Seller terms, in short:");
    console.log("  - You sell the result of your work, done by your agent on your computer.");
    console.log("  - You are responsible for following the terms of your model provider and the licences of the tools");
    console.log("    and data your agent uses.\n");
    console.log("  Every task runs in its own empty folder (~/.stroodle/jobs/<task id>), never in this project.");
    console.log("  It sees no project files, settings or secrets, and a result that looks like it holds a key or token");
    console.log("  is withheld.\n");
    console.log("  Tasks may use:");
    for (const t of tools) console.log(`  - ${t}: ${TOOL_TEXT[t] ?? "a tool of this project's MCP server (runs on this computer as configured)"}`);
    console.log("\n  Change with stroodle sell --tools <list>, stop with stroodle sell --off.");
    console.log("  Restart the agent (stroodle stop, stroodle start) for running daemons.\n");
  });
