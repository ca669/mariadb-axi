import { READ_COMMANDS, runCli, upgradeHint, type MainOptions, type Refusal } from "../../core/src/cli.js";
import { axiError } from "../../core/src/errors.js";
import type { Tool } from "../../core/src/tool.js";
import { VERSION } from "./version.js";

export const TOOL: Tool = {
  name: "mariadb-axi",
  mode: "read-only",
  envPrefix: "MARIADB_AXI",
  banner: {
    mode: "READ-ONLY - one SELECT/WITH/VALUES/SHOW/DESC/EXPLAIN statement per call; results capped at 50 rows",
  },
};

export const DESCRIPTION =
  "READ-ONLY MariaDB CLI for agents - explore schemas and run capped read queries, with TOON output. Writes are refused by a client-side guard plus a read-only session (not a grant check).";

export const TOP_HELP = `usage: mariadb-axi [command] [args] [flags]
commands[11]:
  (none)=live overview (takes -p, -d), find, databases, tables, describe, sample, query, explain, doctor, auth, setup, context (session hooks)
connection flags (every command that reads):
  -p/--profile <name>, -d/--database <name>, --timeout <seconds> (default 30)
flags[3]:
  --json (JSON instead of TOON, for scripts; anywhere on the line), --help, -v/-V/--version
examples:
  mariadb-axi find voucher
  mariadb-axi tables --sort size
  mariadb-axi describe orders customers
  mariadb-axi query "SELECT status, COUNT(*) FROM orders GROUP BY status" -p staging -d shop
  mariadb-axi query --help
`;

/** mariadb-rw-axi's commands answer READ_ONLY here, with the command to use on a local database instead. */
const writeCommand =
  (command: string, usage: string): Refusal =>
  () =>
    axiError(`${command} is a mariadb-rw-axi command - mariadb-axi is read-only`, "READ_ONLY", [`For a local dev database use \`mariadb-rw-axi ${usage}\``]);

const REFUSALS = {
  update: () =>
    axiError("mariadb-axi is read-only and has no update command", "READ_ONLY", [
      "For data on a local dev database use `mariadb-rw-axi exec 'UPDATE ...'`",
      upgradeHint("mariadb-axi"),
    ]),
  exec: writeCommand("exec", 'exec "<sql>"'),
  import: writeCommand("import", "import <file.sql>"),
  db: writeCommand("db", "db <create|drop> <name>"),
};

export async function main(options: MainOptions = {}): Promise<void> {
  await runCli({ tool: TOOL, version: VERSION, description: DESCRIPTION, topHelp: TOP_HELP, commands: READ_COMMANDS, refusals: REFUSALS }, options);
}
