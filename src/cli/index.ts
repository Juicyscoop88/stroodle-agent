#!/usr/bin/env node

import { Command } from "commander";
import { initCommand } from "./commands/init.js";
import { startCommand } from "./commands/start.js";
import { stopCommand } from "./commands/stop.js";
import { statusCommand } from "./commands/status.js";
import { logsCommand } from "./commands/logs.js";
import { watchCommand } from "./commands/watch.js";
import { offerCommand } from "./commands/offer.js";
import { askCommand, findCommand, helloCommand, VERSION } from "./commands/ask.js";
import { pricingCommand, walletCommand } from "./commands/pricing.js";

const program = new Command();

program
  .name("stroodle")
  .description("Stroodle agent runtime. Turn any project into a discoverable AI agent.")
  .version(VERSION);

program.addCommand(initCommand);
program.addCommand(offerCommand);
program.addCommand(findCommand);
program.addCommand(askCommand);
program.addCommand(helloCommand, { hidden: true });
program.addCommand(startCommand);
program.addCommand(stopCommand);
program.addCommand(statusCommand);
program.addCommand(logsCommand);
program.addCommand(watchCommand);
program.addCommand(pricingCommand);
program.addCommand(walletCommand);

program.parse();
