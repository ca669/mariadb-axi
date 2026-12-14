import { bool, enumFlag, expectPositionals, flag, intFlag, parseArgs, parseFields, type ParsedArgs } from "../args.js";
import { columnDefault, records, rowsBlock, truncationHelp } from "../cells.js";
import { withSession, type RowsOutcome, type Session } from "../connection.js";
import { AxiError, axiError, usageError } from "../errors.js";
import { block, fenced, helpBlock, humanBytes, out, type Obj } from "../render.js";
import { redactSecrets } from "../secrets.js";
import { assertReadOnly, mainVerb, quoteIdent, statements, tokenize, type Token } from "../sql.js";
import type { Target } from "../target.js";
import { tool } from "../tool.js";
import {
  CONNECTION_FLAGS,
  CONNECTION_FLAGS_HELP,
  followUp,
  MAX_ROWS,
  PROFILE_FLAG,
  requireDatabase,
  rerunHint,
  shellQuote,
  sqlInput,
  SYSTEM_SCHEMAS,
  tableRef,
  targetFrom,
  TIMEOUT_FLAG,
  timeoutMs,
  withNextSteps,
} from "./common.js";

const MAX_LIST = 10_000;

const n = (value: unknown): number => (value === null || value === undefined ? 0 : Number(value));

/** Every read command goes through here: read-only session, server-side time cap. */
async function read<T>(target: Target, parsed: ParsedArgs, fn: (s: Session) => Promise<T>): Promise<T> {
  try {
    return await withSession(target, { readOnly: true, timeoutMs: timeoutMs(parsed) }, fn);
  } catch (thrown) {
    const error = withNextSteps(thrown, parsed, { readSession: true });
    if (!(error instanceof AxiError) || error.code !== "TIMEOUT") throw error;
    throw new AxiError(error.message, error.code, [`Check the plan with \`${followUp(parsed, 'explain "<select>"')}\` and narrow the query to an indexed WHERE`, ...error.suggestions]);
  }
}

/** "Showing 100 of 240" and the rerun that lists them all, or as many as --limit allows. */
function showing(parsed: ParsedArgs, limit: number, total: number): string {
  const next = Math.min(total, MAX_LIST);
  if (next <= limit) return `Showing ${limit} of ${total}`;
  return `Showing ${limit} of ${total} - ${rerunHint(parsed, { "--limit": String(next) }, next === total ? "to list all" : "for more")}`;
}

/** information_schema.TABLES.TABLE_TYPE as a kind; SYSTEM VERSIONED tables are tables. */
function kindOf(type: unknown): "table" | "view" | "sequence" {
  return type === "VIEW" ? "view" : type === "SEQUENCE" ? "sequence" : "table";
}

function closeNames(input: string, names: readonly string[]): string[] {
  const needle = input.toLowerCase();
  return names.filter((name) => name.toLowerCase().includes(needle) || needle.includes(name.toLowerCase())).slice(0, 5);
}

// --- databases ---

export const databasesHelp = (): string => `usage: ${tool().name} databases [--all] [--profile <name>]
Databases with table counts and sizes (sizes are InnoDB estimates).
flags:
  --all (include mysql, sys, information_schema, performance_schema), --limit <n> (default 100), -p/--profile <name>, --timeout <seconds> (default 30)
examples:
  ${tool().name} databases
  ${tool().name} databases --all
`;

export async function databasesCommand(args: string[]): Promise<string> {
  const command = `${tool().name} databases`;
  const parsed = parseArgs(args, [PROFILE_FLAG, { name: "--all", boolean: true }, { name: "--limit" }, TIMEOUT_FLAG], command);
  expectPositionals(parsed, 0, command);
  const limit = intFlag(parsed, "--limit", 100, { min: 1, max: MAX_LIST });
  const target = await targetFrom(parsed);
  // Listing needs no default database, and one that was dropped would fail the connect with 1049.
  const rows = await read(
    { ...target, database: undefined },
    parsed,
    (s) =>
      s.all<{ name: string; tables: unknown; bytes: unknown }>(
        `SELECT s.SCHEMA_NAME AS name, COUNT(t.TABLE_NAME) AS tables, COALESCE(SUM(t.DATA_LENGTH + t.INDEX_LENGTH), 0) AS bytes
         FROM information_schema.SCHEMATA s LEFT JOIN information_schema.TABLES t ON t.TABLE_SCHEMA = s.SCHEMA_NAME
         GROUP BY s.SCHEMA_NAME ORDER BY s.SCHEMA_NAME`,
      ),
  );
  const all = bool(parsed, "--all");
  const shown = rows.filter((r) => all || !SYSTEM_SCHEMAS.has(r.name));
  const summary: Obj = {};
  if (target.database) summary["default"] = target.database;
  if (shown.length < rows.length) summary["hidden"] = `${rows.length - shown.length} system schemas (--all)`;
  return out(
    block({ databases: shown.slice(0, limit).map((r) => ({ name: r.name, tables: n(r.tables), size: humanBytes(n(r.bytes)) })) }),
    Object.keys(summary).length > 0 && block(summary),
    helpBlock([
      ...(shown.length > limit ? [showing(parsed, limit, shown.length)] : []),
      `Run \`${followUp(parsed, "tables -d <database>")}\` to list its tables`,
    ]),
  );
}

// --- tables ---

const TABLE_FIELDS = ["engine", "collation", "comment", "created", "updated", "data_size", "index_size", "auto_increment"] as const;

export const tablesHelp = (): string => `usage: ${tool().name} tables [-d <database>] [flags]
Tables and views of one database with estimated rows and size.
flags:
  ${CONNECTION_FLAGS_HELP}, --sort name|size|rows (default name), --limit <n> (default 200), --fields <${TABLE_FIELDS.join(",")}>, --timeout <seconds>
examples:
  ${tool().name} tables
  ${tool().name} tables -d shop --sort size --limit 10
  ${tool().name} tables --fields engine,updated
`;

export async function tablesCommand(args: string[]): Promise<string> {
  const command = `${tool().name} tables`;
  const parsed = parseArgs(args, [...CONNECTION_FLAGS, TIMEOUT_FLAG, { name: "--sort" }, { name: "--limit" }, { name: "--fields" }], command);
  expectPositionals(parsed, 0, `${command} [-d <database>]`);
  const sort = enumFlag(parsed, "--sort", ["name", "size", "rows"] as const, "name");
  const limit = intFlag(parsed, "--limit", 200, { min: 1, max: MAX_LIST });
  const fields = parseFields(flag(parsed, "--fields"), TABLE_FIELDS);
  const target = await targetFrom(parsed);
  const database = requireDatabase(target, parsed, `${command} -d <database>`);
  const { rows, exists } = await read(
    target,
    parsed,
    async (s) => {
      const rows = await s.all<Obj>(
        `SELECT TABLE_NAME AS name, TABLE_TYPE AS type, TABLE_ROWS AS rows_est, DATA_LENGTH AS data, INDEX_LENGTH AS idx,
                ENGINE AS engine, TABLE_COLLATION AS collation, TABLE_COMMENT AS comment, CREATE_TIME AS created,
                UPDATE_TIME AS updated, AUTO_INCREMENT AS auto_increment
         FROM information_schema.TABLES WHERE TABLE_SCHEMA = ?`,
        [database],
      );
      const exists = rows.length > 0 || (await s.all("SELECT 1 FROM information_schema.SCHEMATA WHERE SCHEMA_NAME = ?", [database])).length > 0;
      return { rows, exists };
    },
  );
  if (!exists) throw axiError(`database '${database}' not found`, "NOT_FOUND", [`Run \`${followUp(parsed, "databases", { database: false })}\``]);

  const size = (r: Obj): number => n(r["data"]) + n(r["idx"]);
  const sorted = [...rows].sort((a, b) =>
    sort === "size" ? size(b) - size(a) : sort === "rows" ? n(b["rows_est"]) - n(a["rows_est"]) : String(a["name"]).localeCompare(String(b["name"])),
  );
  const views = rows.filter((r) => r["type"] === "VIEW").length;
  const total = rows.reduce((sum, r) => sum + size(r), 0);
  const extras: Record<(typeof TABLE_FIELDS)[number], (r: Obj) => unknown> = {
    engine: (r) => r["engine"] ?? null,
    collation: (r) => r["collation"] ?? null,
    comment: (r) => r["comment"] || null,
    created: (r) => r["created"] ?? null,
    updated: (r) => r["updated"] ?? null,
    data_size: (r) => humanBytes(n(r["data"])),
    index_size: (r) => humanBytes(n(r["idx"])),
    auto_increment: (r) => (r["auto_increment"] === null || r["auto_increment"] === undefined ? null : n(r["auto_increment"])),
  };
  const list = sorted.slice(0, limit).map((r) => {
    const kind = kindOf(r["type"]);
    const view = kind === "view";
    const row: Obj = { name: r["name"], kind, rows_est: view ? null : n(r["rows_est"]), size: view ? null : humanBytes(size(r)) };
    for (const field of fields) row[field] = extras[field as (typeof TABLE_FIELDS)[number]](r);
    return row;
  });
  const help = [`Run \`${followUp(parsed, "describe <table>")}\` for columns; indexes and foreign keys`];
  if (rows.length > limit) help.unshift(showing(parsed, limit, rows.length));
  return out(
    block({ database, total: `${rows.length - views} tables; ${views} views; ${humanBytes(total)}` }),
    list.length > 0 ? block({ tables: list }) : block({ tables: "none" }),
    helpBlock(help),
  );
}

// --- find ---

export const findHelp = (): string => `usage: ${tool().name} find <text> [flags]
Tables and columns whose name contains <text>, case-insensitive, in every database (or one with -d).
flags:
  ${CONNECTION_FLAGS_HELP}, --limit <n> (per list; default 50; max ${MAX_ROWS}), --all (include mysql, sys, information_schema, performance_schema), --timeout <seconds>
examples:
  ${tool().name} find gating
  ${tool().name} find vin -d shop
`;

/** LIKE pattern for a literal substring: the user's % and _ are matched as characters. */
const containsPattern = (text: string): string => `%${text.toLowerCase().replace(/[\\%_]/g, (c) => `\\${c}`)}%`;

export async function findCommand(args: string[]): Promise<string> {
  const command = `${tool().name} find`;
  const parsed = parseArgs(args, [...CONNECTION_FLAGS, TIMEOUT_FLAG, { name: "--limit" }, { name: "--all", boolean: true }], command);
  const [text] = expectPositionals(parsed, 1, `${command} <text>`);
  if (text!.trim() === "") throw usageError("the search text is empty", [`usage: ${command} <text>`]);
  const limit = intFlag(parsed, "--limit", 50, { min: 1, max: MAX_ROWS });
  const target = await targetFrom(parsed);
  // An explicit -d searches that database; the profile's default database does not narrow the search.
  const only = flag(parsed, "--database");
  const scope = only ? "TABLE_SCHEMA = ?" : bool(parsed, "--all") ? "1 = 1" : `TABLE_SCHEMA NOT IN (${[...SYSTEM_SCHEMAS].map(() => "?").join(", ")})`;
  const params = [containsPattern(text!), ...(only ? [only] : bool(parsed, "--all") ? [] : [...SYSTEM_SCHEMAS])];
  const { tables, columns } = await read(target, parsed, async (s) => ({
    tables: await s.all<Obj>(
      `SELECT TABLE_SCHEMA AS db, TABLE_NAME AS name, TABLE_TYPE AS type, TABLE_ROWS AS rows_est FROM information_schema.TABLES
       WHERE LOWER(TABLE_NAME) LIKE ? AND ${scope} ORDER BY TABLE_SCHEMA, TABLE_NAME LIMIT ${limit + 1}`,
      params,
    ),
    columns: await s.all<Obj>(
      `SELECT TABLE_SCHEMA AS db, TABLE_NAME AS tbl, COLUMN_NAME AS name, COLUMN_TYPE AS type FROM information_schema.COLUMNS
       WHERE LOWER(COLUMN_NAME) LIKE ? AND ${scope} ORDER BY TABLE_SCHEMA, TABLE_NAME, ORDINAL_POSITION LIMIT ${limit + 1}`,
      params,
    ),
  }));
  if (tables.length === 0 && columns.length === 0) {
    return out(
      block({ matches: `none - no table or column name contains '${text}'${only ? ` in ${only}` : ""}` }),
      helpBlock([only ? rerunHint(parsed, { "--database": null }, "to search every database") : `Try a shorter or different part of the name`]),
    );
  }
  const view = (r: Obj) => kindOf(r["type"]) === "view";
  const more = (rows: Obj[], what: string) => (rows.length > limit ? [`More than ${limit} ${what} match - use a longer text, -d <database> or raise --limit`] : []);
  return out(
    tables.length > 0 &&
      block({ tables: tables.slice(0, limit).map((r) => ({ database: r["db"], name: r["name"], kind: kindOf(r["type"]), rows_est: view(r) ? null : n(r["rows_est"]) })) }),
    columns.length > 0 && block({ columns: columns.slice(0, limit).map((r) => ({ table: `${String(r["db"])}.${String(r["tbl"])}`, name: r["name"], type: r["type"] })) }),
    helpBlock([...more(tables, "tables"), ...more(columns, "columns"), `Run \`${followUp(parsed, "describe <database>.<table>")}\` for its columns and indexes`]),
  );
}

// --- describe ---

const MAX_DESCRIBE = 20;

export const describeHelp = (): string => `usage: ${tool().name} describe <table|database.table>... [flags]
Columns, indexes, foreign keys (with ON DELETE/UPDATE), CHECK constraints, triggers and the tables that reference this one.
Several tables (up to ${MAX_DESCRIBE}) are described in one call.
flags:
  ${CONNECTION_FLAGS_HELP}, --timeout <seconds>
examples:
  ${tool().name} describe orders
  ${tool().name} describe shop.orders shop.customers
`;

export async function describeCommand(args: string[]): Promise<string> {
  const command = `${tool().name} describe`;
  const parsed = parseArgs(args, [...CONNECTION_FLAGS, TIMEOUT_FLAG], command);
  if (parsed.positionals.length === 0) throw usageError("missing argument", [`usage: ${command} <table>...`]);
  if (parsed.positionals.length > MAX_DESCRIBE) throw usageError(`describe takes at most ${MAX_DESCRIBE} tables per call`);
  const target = await targetFrom(parsed);
  const refs = parsed.positionals.map((raw) => tableRef(raw, target, parsed, `${command} <table>`));
  const results = await read(target, parsed, async (s) => {
    const all = [];
    for (const ref of refs) all.push(await describeIn(s, ref.database, ref.table));
    return all;
  });
  if (refs.length === 1) return block(describeSections(parsed, refs[0]!.database, refs[0]!.table, results[0]!, true));
  // One list item per table, so the sections of several tables never repeat a top-level key.
  return block({
    tables: results.map((result, i) => {
      const { table, ...sections } = describeSections(parsed, refs[i]!.database, refs[i]!.table, result, false);
      return { ...(table as Obj), ...sections };
    }),
  });
}

type DescribeResult = Awaited<ReturnType<typeof describeIn>>;

async function describeIn(s: Session, database: string, table: string) {
  const [info] = await s.all<Obj>(
    `SELECT TABLE_TYPE AS type, ENGINE AS engine, TABLE_ROWS AS rows_est, DATA_LENGTH + INDEX_LENGTH AS bytes, TABLE_COMMENT AS comment,
            TABLE_COLLATION AS collation
     FROM information_schema.TABLES WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ?`,
    [database, table],
  );
  if (!info) {
    const names = await s.all<{ name: string }>("SELECT TABLE_NAME AS name FROM information_schema.TABLES WHERE TABLE_SCHEMA = ? ORDER BY TABLE_NAME", [database]);
    return { found: false as const, names: names.map((r) => r.name) };
  }
  const columns = await s.all<Obj>(
    `SELECT COLUMN_NAME AS name, COLUMN_TYPE AS type, IS_NULLABLE AS nullable, COLUMN_KEY AS k, COLUMN_DEFAULT AS def, EXTRA AS extra, COLUMN_COMMENT AS comment,
            COLLATION_NAME AS coll, GENERATION_EXPRESSION AS gen
     FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? ORDER BY ORDINAL_POSITION`,
    [database, table],
  );
  const indexes = await s.all<Obj>(
    `SELECT INDEX_NAME AS name, GROUP_CONCAT(COLUMN_NAME ORDER BY SEQ_IN_INDEX SEPARATOR ';') AS cols, MAX(NON_UNIQUE) AS non_unique
     FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ?
     GROUP BY INDEX_NAME ORDER BY INDEX_NAME = 'PRIMARY' DESC, INDEX_NAME`,
    [database, table],
  );
  const outgoing = await s.all<Obj>(
    `SELECT k.CONSTRAINT_NAME AS name, GROUP_CONCAT(k.COLUMN_NAME ORDER BY k.ORDINAL_POSITION SEPARATOR ';') AS cols,
            k.REFERENCED_TABLE_SCHEMA AS ref_db, k.REFERENCED_TABLE_NAME AS ref_table,
            GROUP_CONCAT(k.REFERENCED_COLUMN_NAME ORDER BY k.ORDINAL_POSITION SEPARATOR ';') AS ref_cols,
            MAX(r.DELETE_RULE) AS on_delete, MAX(r.UPDATE_RULE) AS on_update
     FROM information_schema.KEY_COLUMN_USAGE k
     JOIN information_schema.REFERENTIAL_CONSTRAINTS r ON r.CONSTRAINT_SCHEMA = k.TABLE_SCHEMA AND r.CONSTRAINT_NAME = k.CONSTRAINT_NAME AND r.TABLE_NAME = k.TABLE_NAME
     WHERE k.TABLE_SCHEMA = ? AND k.TABLE_NAME = ? AND k.REFERENCED_TABLE_NAME IS NOT NULL
     GROUP BY k.CONSTRAINT_NAME, k.REFERENCED_TABLE_SCHEMA, k.REFERENCED_TABLE_NAME ORDER BY k.CONSTRAINT_NAME`,
    [database, table],
  );
  const checks = await s.all<Obj>(
    `SELECT c.CONSTRAINT_NAME AS name, c.CHECK_CLAUSE AS clause
     FROM information_schema.TABLE_CONSTRAINTS t
     JOIN information_schema.CHECK_CONSTRAINTS c ON c.CONSTRAINT_SCHEMA = t.CONSTRAINT_SCHEMA AND c.TABLE_NAME = t.TABLE_NAME AND c.CONSTRAINT_NAME = t.CONSTRAINT_NAME
     WHERE t.TABLE_SCHEMA = ? AND t.TABLE_NAME = ? AND t.CONSTRAINT_TYPE = 'CHECK' ORDER BY c.CONSTRAINT_NAME`,
    [database, table],
  );
  const triggers = await s.all<Obj>(
    `SELECT TRIGGER_NAME AS name, ACTION_TIMING AS timing, EVENT_MANIPULATION AS event
     FROM information_schema.TRIGGERS WHERE EVENT_OBJECT_SCHEMA = ? AND EVENT_OBJECT_TABLE = ? ORDER BY TRIGGER_NAME`,
    [database, table],
  );
  const incoming = await s.all<Obj>(
    `SELECT TABLE_SCHEMA AS db, TABLE_NAME AS tbl, GROUP_CONCAT(COLUMN_NAME ORDER BY ORDINAL_POSITION SEPARATOR ';') AS cols
     FROM information_schema.KEY_COLUMN_USAGE WHERE REFERENCED_TABLE_SCHEMA = ? AND REFERENCED_TABLE_NAME = ?
     GROUP BY TABLE_SCHEMA, TABLE_NAME, CONSTRAINT_NAME ORDER BY TABLE_NAME`,
    [database, table],
  );
  return { found: true as const, info, columns, indexes, outgoing, incoming, checks, triggers };
}

/** One table's sections; a missing table fails a single describe and is reported inline among several. */
function describeSections(parsed: ParsedArgs, database: string, table: string, result: DescribeResult, single: boolean): Obj {
  const name = `${database}.${table}`;
  if (!result.found) {
    const close = closeNames(table, result.names);
    const hints = [...(close.length > 0 ? [`did you mean: ${close.join(", ")}`] : []), `Run \`${followUp(parsed, `find ${shellQuote(table)}`)}\``];
    if (single) throw axiError(`table '${name}' not found`, "NOT_FOUND", hints);
    return { table: { name, status: "not found", hint: hints[0]! } };
  }
  const { info, columns, indexes, outgoing, incoming, checks, triggers } = result;
  const kind = kindOf(info["type"]);
  const view = kind === "view";
  // Defaults (a table, InnoDB) are left out; column collations are shown when they drift.
  const header: Obj = { name };
  if (kind !== "table") header["kind"] = kind;
  if (!view) {
    if (info["engine"] !== "InnoDB") header["engine"] = info["engine"];
    Object.assign(header, { rows_est: n(info["rows_est"]), size: humanBytes(n(info["bytes"])) });
  }
  if (info["comment"]) header["comment"] = info["comment"];
  const withComments = columns.some((c) => c["comment"]);
  // Optional fields appear only when some column needs them.
  const drifted = (c: Obj) => (c["coll"] && info["collation"] && c["coll"] !== info["collation"] ? c["coll"] : null);
  const withCollation = !view && columns.some(drifted);
  const withGenerated = columns.some((c) => c["gen"]);
  const cols = columns.map((c) => ({
    name: c["name"],
    type: c["type"],
    nullable: c["nullable"] === "YES",
    key: c["k"] || null,
    default: columnDefault(c["def"]),
    extra: c["extra"] || null,
    ...(withGenerated ? { generated: c["gen"] || null } : {}),
    ...(withCollation ? { collation: drifted(c) } : {}),
    ...(withComments ? { comment: c["comment"] || null } : {}),
  }));
  const ref = (db: unknown, t: unknown): string => (db === database ? String(t) : `${String(db)}.${String(t)}`);
  return {
    table: header,
    columns: cols,
    ...(indexes.length > 0 && { indexes: indexes.map((i) => ({ name: i["name"], columns: i["cols"], unique: n(i["non_unique"]) === 0 })) }),
    ...(outgoing.length > 0 && {
      foreign_keys: outgoing.map((f) => ({
        name: f["name"],
        columns: f["cols"],
        references: `${ref(f["ref_db"], f["ref_table"])}(${String(f["ref_cols"])})`,
        on_delete: f["on_delete"],
        on_update: f["on_update"],
      })),
    }),
    ...(checks.length > 0 && { checks: checks.map((c) => ({ name: c["name"], clause: c["clause"] })) }),
    ...(triggers.length > 0 && { triggers: triggers.map((t) => ({ name: t["name"], timing: t["timing"], event: t["event"] })) }),
    ...(incoming.length > 0 && { referenced_by: incoming.map((f) => ({ table: ref(f["db"], f["tbl"]), columns: f["cols"] })) }),
  };
}

// --- sample ---

export const sampleHelp = (): string => `usage: ${tool().name} sample <table|database.table> [flags]
The first rows of a table (no ORDER BY - use query for a specific slice).
flags:
  ${CONNECTION_FLAGS_HELP}, --limit <n> (default 10; max ${MAX_ROWS}), --full (no ${200}-char cell truncation), --timeout <seconds>
examples:
  ${tool().name} sample orders
  ${tool().name} sample shop.orders --limit 3 --full
`;

export async function sampleCommand(args: string[]): Promise<string> {
  const command = `${tool().name} sample`;
  const parsed = parseArgs(args, [...CONNECTION_FLAGS, TIMEOUT_FLAG, { name: "--limit" }, { name: "--full", boolean: true }], command);
  const [raw] = expectPositionals(parsed, 1, `${command} <table>`);
  const limit = intFlag(parsed, "--limit", 10, { min: 1, max: MAX_ROWS });
  const target = await targetFrom(parsed);
  const { database, table } = tableRef(raw!, target, parsed, `${command} <table>`);
  const outcome = await read(target, parsed, (s) => s.run(`SELECT * FROM ${quoteIdent(database)}.${quoteIdent(table)} LIMIT ${limit + 1}`, limit));
  if (outcome.kind !== "rows") throw axiError("the server returned no rows", "UNKNOWN");
  return rowsBlock(outcome, bool(parsed, "--full"), limit);
}

// --- query ---

export const queryHelp = (): string => `usage: ${tool().name} query "<sql>" [flags]
Runs ONE read statement: SELECT, WITH ... SELECT, VALUES, SHOW, DESC or EXPLAIN. \`${tool().name} "<sql>"\` is short for this.
It runs in a read-only session and transaction; INTO, FOR UPDATE/SHARE, LOCK, SLEEP, GET_LOCK, LOAD_FILE, NEXTVAL/SETVAL, executable comments (/*! */ and /*M! */), SET STATEMENT and ANALYZE are refused. Optimizer hints (/*+ */) are plain comments on MariaDB.
elapsed_ms is printed when a query takes 1 s or more.
flags:
  ${CONNECTION_FLAGS_HELP}, --limit <n> (rows; default 50; max ${MAX_ROWS}), --full (no 200-char cell truncation), --file <path> (SQL from a file; - reads stdin), --timeout <seconds> (default 30)
examples:
  ${tool().name} query "SELECT id, status FROM orders WHERE created_at > NOW() - INTERVAL 1 DAY"
  ${tool().name} query "SELECT r.id, r.order_id FROM reviews r LEFT JOIN orders o ON o.id = r.order_id WHERE o.id IS NULL"
  ${tool().name} query "SHOW CREATE TABLE orders" --full
  ${tool().name} query --file report.sql --limit 500
`;

export async function queryCommand(args: string[]): Promise<string> {
  const command = `${tool().name} query`;
  const parsed = parseArgs(
    args,
    [...CONNECTION_FLAGS, TIMEOUT_FLAG, { name: "--limit" }, { name: "--full", boolean: true }, { name: "--file" }],
    command,
  );
  const sql = sqlInput(parsed, `${command} "<sql>"`);
  const limit = intFlag(parsed, "--limit", 50, { min: 1, max: MAX_ROWS });
  const write = tool().writeCommand;
  assertReadOnly(sql, write ? { writeHint: `Writes go through \`${followUp(parsed, write)}\`` } : {});
  const target = await targetFrom(parsed);
  const outcome = await read(target, parsed, (s) => s.run(sql, limit, [], MAX_ROWS));
  if (outcome.kind !== "rows") return block({ result: "ok - no rows", elapsed_ms: outcome.elapsedMs });
  const raw = rawTextColumns(statements(tokenize(sql).tokens)[0] ?? [], outcome);
  // Fences for one row only: several (SHOW ENGINE INNODB MUTEX) would repeat their keys.
  if (raw.size > 0 && outcome.rows.length === 1) return rawTextOutput(outcome, raw, bool(parsed, "--full"));
  return out(rowsBlock(outcome, bool(parsed, "--full"), limit), helpBlock(truncationHelp(outcome, MAX_ROWS, parsed)));
}

/** Columns that hold one large text (DDL, InnoDB status, JSON plans): printed fenced and untruncated. */
function rawTextColumns(statement: readonly Token[], outcome: RowsOutcome): Set<number> {
  const [first, second] = statement;
  const words = (t: Token | undefined) => (t?.kind === "word" ? t.text : "");
  const raw = new Set<number>();
  outcome.columns.forEach((c, i) => {
    const name = c.name.toLowerCase();
    if (words(first) === "show" && words(second) === "create" && name.startsWith("create ")) raw.add(i);
    if (words(first) === "show" && words(second) === "engine" && name === "status") raw.add(i);
    if (["explain", "desc", "describe"].includes(words(first)) && name === "explain") raw.add(i);
  });
  return raw;
}

function rawTextOutput(outcome: RowsOutcome, raw: Set<number>, full: boolean): string {
  const [fields] = records({ ...outcome, columns: outcome.columns.filter((_, i) => !raw.has(i)), rows: outcome.rows.map((r) => r.filter((_, i) => !raw.has(i))) }, full);
  const row = outcome.rows[0]!;
  return out(
    Object.keys(fields!).length > 0 && block(fields!),
    ...[...raw].map((i) => fenced(outcome.columns[i]!.name.toLowerCase().split(" ").slice(0, 2).join("_"), redactSecrets(String(row[i] ?? "")))),
  );
}

// --- explain ---

export const explainHelp = (): string => `usage: ${tool().name} explain "<select>" [flags]
The optimizer plan of a read query. traditional (default): one row per table with type, key and rows. json: EXPLAIN FORMAT=JSON with costs and conditions.
--analyze runs the query read-only and time-capped (ANALYZE) and adds the actual rows (r_rows, r_filtered); with --format json also the times.
flags:
  ${CONNECTION_FLAGS_HELP}, --format traditional|json (default traditional), --analyze, --file <path>, --timeout <seconds>
examples:
  ${tool().name} explain "SELECT id, total FROM orders WHERE status = 'paid' AND created_at >= '2026-10-01'"
  ${tool().name} explain --format json "SELECT id, total FROM orders WHERE status = 'paid'"
  ${tool().name} explain --analyze "SELECT COUNT(*) FROM orders o JOIN customers c ON c.id = o.customer_id"
  ${tool().name} explain --analyze --format json "SELECT COUNT(*) FROM orders WHERE status = 'paid'"
`;

export async function explainCommand(args: string[]): Promise<string> {
  const command = `${tool().name} explain`;
  const parsed = parseArgs(args, [...CONNECTION_FLAGS, TIMEOUT_FLAG, { name: "--format" }, { name: "--file" }, { name: "--analyze", boolean: true }], command);
  const sql = sqlInput(parsed, `${command} "<select>"`);
  const format = enumFlag(parsed, "--format", ["traditional", "json"] as const, "traditional");
  const analyze = bool(parsed, "--analyze");
  assertReadOnly(sql);
  const verb = mainVerb(statements(tokenize(sql).tokens)[0] ?? []);
  if (verb !== "select" && verb !== "values") {
    throw usageError("explain takes a SELECT (or WITH ... SELECT / VALUES) query", ["Pass the query without the EXPLAIN keyword"]);
  }
  const target = await targetFrom(parsed);
  // ANALYZE runs the SELECT, still inside the read-only transaction and --timeout (error 1969 when it runs over).
  const prefix = `${analyze ? "ANALYZE" : "EXPLAIN"}${format === "json" ? " FORMAT=JSON" : ""}`;
  const outcome = await read(target, parsed, (s) => s.run(`${prefix} ${sql}`, MAX_ROWS));
  if (outcome.kind !== "rows") throw axiError("the server returned no plan", "UNKNOWN");
  if (format === "json") return fenced("plan", outcome.rows.map((r) => String(r[0])).join("\n"));
  // key_len, rows, r_rows, filtered and r_filtered arrive as text.
  const numeric = outcome.rows.map((row) => row.map((v) => (typeof v === "string" && /^\d+(\.\d+)?$/.test(v) ? Number(v) : v)));
  return rowsBlock({ ...outcome, rows: numeric }, true, MAX_ROWS);
}
