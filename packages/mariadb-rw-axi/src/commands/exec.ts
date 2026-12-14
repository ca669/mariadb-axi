import { bool, flag, intFlag, parseArgs } from "../../../core/src/args.js";
import { rowsBlock, truncationHelp } from "../../../core/src/cells.js";
import { CONNECTION_FLAGS, CONNECTION_FLAGS_HELP, followUp, MAX_ROWS, rerunHint, shellQuote, sqlInput, targetFrom, withNextSteps } from "../../../core/src/commands/common.js";
import { withSession } from "../../../core/src/connection.js";
import { block, helpBlock, out, snippet, type Obj } from "../../../core/src/render.js";
import { describeTarget } from "../../../core/src/target.js";
import { classifyReadings, singleStatement } from "../classify.js";

export const EXEC_HELP = `usage: mariadb-rw-axi exec "<sql>" [flags]
WRITES. Runs ONE statement of any kind on a loopback database, with no time limit.
Irreversible statements preview until --confirm - DROP, TRUNCATE, ALTER ... DROP/TRUNCATE PARTITION/DISCARD TABLESPACE,
REPLACE, DELETE/UPDATE without WHERE, CREATE OR REPLACE TABLE/SEQUENCE/DATABASE/SCHEMA/USER/ROLE,
PURGE BINARY LOGS, RESET MASTER, and SET STATEMENT ... FOR <any of these>.
flags:
  ${CONNECTION_FLAGS_HELP}, --confirm, --file <path> (or - for stdin), --limit <n> (rows if it returns any; default 50), --full
examples:
  mariadb-rw-axi exec "UPDATE orders SET status = 'paid' WHERE id = 42"
  mariadb-rw-axi exec "CREATE INDEX by_status_created ON orders (status, created_at) ALGORITHM=INPLACE LOCK=NONE"
  mariadb-rw-axi exec "INSERT INTO customers (id, name) VALUES (1, 'Ada') ON DUPLICATE KEY UPDATE name = VALUES(name)"
  mariadb-rw-axi exec "TRUNCATE TABLE sessions" --confirm
`;

// "Changed" repeats affected_rows (FOUND_ROWS is off); warnings get their own block.
const INFO_KEYS: Record<string, string | null> = { "rows matched": "matched_rows", changed: null, warnings: null };

/** "Rows matched: 1  Changed: 0  Warnings: 0" -> numbers; zero counts except matched_rows are dropped. */
function infoFields(info: string): Obj {
  if (!info) return {};
  const fields: Obj = {};
  const pairs = [...info.matchAll(/([A-Za-z ]+):\s*(\d+)/g)];
  if (pairs.length === 0) return { info };
  for (const [, label, value] of pairs) {
    const name = label!.trim().toLowerCase();
    const key = name in INFO_KEYS ? INFO_KEYS[name] : name.replace(/ /g, "_");
    if (key && (Number(value) > 0 || key === "matched_rows")) fields[key] = Number(value);
  }
  return fields;
}

export async function execCommand(args: string[]): Promise<string> {
  const command = "mariadb-rw-axi exec";
  const parsed = parseArgs(
    args,
    [...CONNECTION_FLAGS, { name: "--confirm", boolean: true }, { name: "--file" }, { name: "--limit" }, { name: "--full", boolean: true }],
    command,
  );
  const sql = sqlInput(parsed, `${command} "<sql>"`);
  const limit = intFlag(parsed, "--limit", 50, { min: 1, max: MAX_ROWS });
  // A script from a file or stdin can go to import as it is.
  const file = flag(parsed, "--file") ?? (parsed.positionals[0] === "-" ? "-" : undefined);
  const { verb, irreversible } = classifyReadings(sql, singleStatement(sql, followUp(parsed, `import ${file ? shellQuote(file) : "<file.sql>"}`))).classification;
  const target = await targetFrom(parsed);

  if (irreversible && !bool(parsed, "--confirm")) {
    return out(
      block({ preview: { statement: snippet(sql), risk: `irreversible - ${irreversible}`, target: describeTarget(target) } }),
      helpBlock([`Nothing was run. ${rerunHint(parsed, { "--confirm": true }, "to execute")}`]),
    );
  }

  const { outcome, warnings } = await withSession(target, { readOnly: false }, async (s) => {
    const outcome = await s.run(sql, limit, [], MAX_ROWS);
    const warnings = outcome.kind === "ok" && outcome.warnings > 0 ? await s.all<Obj>("SHOW WARNINGS") : [];
    return { outcome, warnings };
  }).catch((error: unknown) => {
    throw withNextSteps(error, parsed, { readSession: false });
  });
  if (outcome.kind === "rows") return out(rowsBlock(outcome, bool(parsed, "--full"), limit), helpBlock(truncationHelp(outcome, MAX_ROWS, parsed)));

  const result: Obj = { statement: snippet(sql), verb: verb.toUpperCase(), affected_rows: outcome.affectedRows };
  if (outcome.insertId > 0) result["insert_id"] = outcome.insertId;
  Object.assign(result, infoFields(outcome.info));
  result["elapsed_ms"] = outcome.elapsedMs;
  return out(
    block({ exec: result }),
    warnings.length > 0 && block({ warnings: warnings.map((w) => ({ level: w["Level"], code: w["Code"], message: w["Message"] })) }),
  );
}
