import { READ_COMMANDS, runCli, upgradeHint, type MainOptions } from "../../core/src/cli.js";
import { usageError } from "../../core/src/errors.js";
import type { Tool } from "../../core/src/tool.js";
import { dbCommand, DB_HELP } from "./commands/db.js";
import { execCommand, EXEC_HELP } from "./commands/exec.js";
import { importCommand, IMPORT_HELP } from "./commands/import.js";
import { loopbackOnly } from "./loopback.js";
import { VERSION } from "./version.js";

export const TOOL: Tool = {
  name: "mariadb-rw-axi",
  mode: "read-write",
  envPrefix: "MARIADB_RW_AXI",
  banner: {
    warning: "WRITE-CAPABLE - exec; import and db can modify and DROP data",
    scope: "loopback hosts only - 127.0.0.0/8; IPv6 loopback; unix sockets. An SSH tunnel to 127.0.0.1 also counts as loopback - never tunnel to a shared database",
    reads: "query; sample; describe and the other read commands still run read-only",
  },
  checkTarget: loopbackOnly,
  writeCommand: 'exec "<sql>"',
};

export const DESCRIPTION =
  "WRITE ACCESS - MariaDB CLI for agents that CAN MODIFY AND DROP DATA on loopback databases (local dev): exec, import, db create/drop, plus every read-only mariadb-axi command. Irreversible statements preview until --confirm. Use mariadb-axi for anything that is not local.";

export const TOP_HELP = `usage: mariadb-rw-axi [command] [args] [flags]
WARNING: WRITE-CAPABLE. exec, import and db change data; loopback hosts and unix sockets only (an SSH tunnel to 127.0.0.1 counts as loopback).
Read commands (query, sample, ...) still run in a read-only session - writes go through exec.
commands[14]:
  (none)=live overview (takes -p, -d), exec, import, db, find, databases, tables, describe, sample, query, explain, doctor, auth, setup, context (session hooks)
connection flags (every command that connects):
  -p/--profile <name>, -d/--database <name>
flags[3]:
  --json (JSON instead of TOON, for scripts; anywhere on the line), --help, -v/-V/--version
examples:
  mariadb-rw-axi
  mariadb-rw-axi exec "UPDATE orders SET status = 'paid' WHERE id = 42"
  mariadb-rw-axi exec "DROP TABLE tmp_import" --confirm
  mariadb-rw-axi import dump.sql -d shop_test --confirm
  mariadb-rw-axi db create shop_test
  mariadb-rw-axi query "SELECT COUNT(*) FROM orders"
  mariadb-rw-axi exec --help
`;

export async function main(options: MainOptions = {}): Promise<void> {
  await runCli(
    {
      tool: TOOL,
      version: VERSION,
      description: DESCRIPTION,
      topHelp: TOP_HELP,
      commands: {
        exec: { run: execCommand, help: () => EXEC_HELP },
        import: { run: importCommand, help: () => IMPORT_HELP },
        db: { run: dbCommand, help: () => DB_HELP },
        ...READ_COMMANDS,
      },
      refusals: {
        update: () => usageError("mariadb-rw-axi has no update command", ["Run `mariadb-rw-axi exec 'UPDATE ...'` to change data", upgradeHint("mariadb-rw-axi")]),
      },
    },
    options,
  );
}
