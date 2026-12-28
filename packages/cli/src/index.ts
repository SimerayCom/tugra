#!/usr/bin/env node
import { Command } from "commander";
import { CLI_VERSION } from "./version";
import { printError } from "./output";
import * as auth from "./commands/auth";
import * as resources from "./commands/resources";
import * as reboot from "./commands/reboot";
import * as oob from "./commands/oob";
import * as cutover from "./commands/cutover";
import * as run from "./commands/run";
import * as coolify from "./commands/coolify";
import * as api from "./commands/api";
import * as objects from "./commands/objects";
import * as version from "./commands/version";
import * as policy from "./commands/policy";
import * as projects from "./commands/projects";
import * as testRuns from "./commands/test-runs";
import * as fleet from "./commands/fleet";
import * as appDomains from "./commands/app-domains";

const program = new Command();
program
  .name("tugra")
  .description("Command-line client for the Tugra self-hosted PaaS. Authenticate with `tugra login`.")
  .version(CLI_VERSION, "-V, --version", "output the CLI version");

auth.register(program);
resources.register(program);
appDomains.register(program);
reboot.register(program);
oob.register(program);
api.register(program);
objects.register(program);
cutover.register(program);
run.register(program);
coolify.register(program);
version.register(program);
policy.register(program);
projects.register(program);
testRuns.register(program);
fleet.register(program);

program.parseAsync(process.argv).catch((err) => {
  printError(err);
  process.exitCode = 1;
});
