import { readFileSync } from "node:fs";
import { flag, intFlag, type FlagSpec, type ParsedArgs } from "../args.js";
import { AxiError, serverErrno, usageError, withSuggestionsFirst } from "../errors.js";
import { redactSecrets } from "../secrets.js";
import { resolveTarget, type Target } from "../target.js";
import { tool } from "../tool.js";

/** Accepted by every command that connects. */
export const PROFILE_FLAG: FlagSpec = { name: "--profile", alias: "-p" };
export const CONNECTION_FLAGS: readonly FlagSpec[] = [PROFILE_FLAG, { name: "--database", alias: "-d" }];
export const TIMEOUT_FLAG: FlagSpec = { name: "--timeout" };
export const CONNECTION_FLAGS_HELP = "-p/--profile <name>, -d/--database <name>";

export const SYSTEM_SCHEMAS: ReadonlySet<string> = new Set(["mysql", "sys", "information_schema", "performance_schema"]);

export const DEFAULT_TIMEOUT_S = 30;
export const MAX_ROWS = 1000;

export function timeoutMs(parsed: ParsedArgs): number {
  return intFlag(parsed, "--timeout", DEFAULT_TIMEOUT_S, { min: 1, max: 3600 }) * 1000;
}

export async function targetFrom(parsed: ParsedArgs): Promise<Target> {
  const profile = flag(parsed, "--profile");
  const database = flag(parsed, "--database");
  return resolveTarget({ ...(profile ? { profile } : {}), ...(database ? { database } : {}) });
}

// Words that need no quoting in sh or zsh (a leading `=` expands in zsh).
const SHELL_WORD = /^[\w@%+:,./-][\w@%+=:,./-]*$/;

/** POSIX single-quote quoting, so a hint pastes back into a shell unchanged. */
export function shellQuote(word: string): string {
  return SHELL_WORD.test(word) ? word : `'${word.replace(/'/g, `'\\''`)}'`;
}

/** `mariadb-axi describe <table> -p staging -d shop`: a follow-up command on the connection this one used. */
export function followUp(parsed: ParsedArgs, rest: string, options: { database?: boolean } = {}): string {
  const profile = flag(parsed, "--profile");
  const database = options.database === false ? undefined : flag(parsed, "--database");
  return [tool().name, rest, ...(profile ? ["-p", shellQuote(profile)] : []), ...(database ? ["-d", shellQuote(database)] : [])].join(" ");
}

export interface NextStepOptions {
  /** A read-only session (the 1064 and 1049 hints differ for writes). */
  readSession: boolean;
  /** The command connects without a database, so 1044 is about the account's privileges, not a database to pick. */
  accountLevel?: boolean;
  /** Rerunning the command repeats nothing that was applied (default true); false leaves out the 1046 rerun hint. */
  rerunSafe?: boolean;
}

/** MariaDB 1146 names the table as `Table '<db>.<table>' doesn't exist`. */
const MISSING_TABLE = /^Table '([^'.]+)\.[^']*' doesn't exist/;

/** Next steps for a server error, by its errno, on the connection this command used; [] for other errors. */
export function serverErrorHints(error: unknown, parsed: ParsedArgs, options: NextStepOptions): string[] {
  const databases = `Run \`${followUp(parsed, "databases", { database: false })}\` to list the databases`;
  const doctor = `Run \`${followUp(parsed, "doctor", { database: false })}\` to see what this account may do`;
  switch (serverErrno(error)) {
    case 1146: {
      // The missing table's database, which need not be the -d of this command.
      const db = error instanceof AxiError ? MISSING_TABLE.exec(error.message)?.[1] : undefined;
      const tables = db
        ? followUp(parsed, `tables -d ${shellQuote(db)}`, { database: false })
        : flag(parsed, "--database")
          ? followUp(parsed, "tables")
          : followUp(parsed, "tables -d <database>", { database: false });
      return [`Run \`${tables}\` to list its tables`, `Run \`${followUp(parsed, "find <name>", { database: false })}\` to search table and column names`];
    }
    case 1049: {
      const missing = options.readSession ? undefined : flag(parsed, "--database");
      return [...(missing ? [`Run \`${followUp(parsed, `db create ${shellQuote(missing)}`, { database: false })}\` to create it`] : []), databases];
    }
    case 1044:
      return [options.accountLevel ? doctor : databases];
    case 1046:
      return [...(options.rerunSafe === false ? [] : [rerunHint(parsed, { "--database": "<database>" }, "to pick a database")]), databases];
    case 1054:
      return [`Run \`${followUp(parsed, "describe <table>")}\` for its columns`];
    case 1064:
      return [
        options.readSession
          ? "Check the statement - read sessions use default MariaDB quoting with backticks for identifiers and single quotes for strings"
          : "Check the statement against MariaDB syntax",
      ];
    case 1142:
    case 1143:
      return [doctor];
    case 1792: {
      const write = tool().writeCommand;
      return ["The statement writes data, so the read-only session refused it", ...(write ? [`Writes go through \`${followUp(parsed, write)}\``] : [])];
    }
    default:
      return [];
  }
}

/** A server error with the next steps for its errno put first; anything else unchanged. */
export function withNextSteps(error: unknown, parsed: ParsedArgs, options: NextStepOptions): unknown {
  if (!(error instanceof AxiError)) return error;
  return withSuggestionsFirst(error, serverErrorHints(error, parsed, options));
}

type RerunSet = Record<string, string | true | null>;

/** A `<name>` value from `set` is a placeholder for the reader to fill in, shown unquoted like the ones in followUp(). */
const PLACEHOLDER = /^<[\w-]+>$/;

interface RerunArg {
  text: string;
  /** Inserted from `set` as a placeholder: printed unquoted. */
  placeholder: boolean;
}

/** This command's arguments with flags changed: `set` replaces or adds flags (true for a boolean) and removes them (null). */
function rerunArgs(parsed: ParsedArgs, set: RerunSet): RerunArg[] {
  const given = (texts: readonly string[]): RerunArg[] => texts.map((text) => ({ text, placeholder: false }));
  const tokens = (name: string): RerunArg[] => {
    const value = set[name];
    if (value === null || value === undefined) return [];
    if (value === true) return given([name]);
    return [
      { text: name, placeholder: false },
      { text: value, placeholder: PLACEHOLDER.test(value) },
    ];
  };
  const args: RerunArg[] = [];
  const replaced = new Set<string>();
  let at = 0;
  for (const span of parsed.spans) {
    if (!Object.hasOwn(set, span.name)) continue;
    args.push(...given(parsed.args.slice(at, span.start)), ...(replaced.has(span.name) ? [] : tokens(span.name)));
    replaced.add(span.name);
    at = span.end;
  }
  args.push(...given(parsed.args.slice(at)));
  // New flags go before a `--` terminator, after which they would read as positionals.
  const end = args.findIndex((arg) => !arg.placeholder && arg.text === "--");
  args.splice(end === -1 ? args.length : end, 0, ...Object.keys(set).filter((name) => !replaced.has(name)).flatMap(tokens));
  return args;
}

/** The command reads its input from stdin: a positional `-` or `--file -`. */
const readsStdin = (parsed: ParsedArgs): boolean => parsed.positionals.includes("-") || flag(parsed, "--file") === "-";

/**
 * "Run `<this command, flags changed>` <why>"; see rerunArgs() for `set`. A command that read stdin
 * needs the same input again, so its hint says to pipe it in.
 * An argument holding a password is never repeated: the hint then names the change only.
 */
export function rerunHint(parsed: ParsedArgs, set: RerunSet, why: string): string {
  const args = rerunArgs(parsed, set);
  if (args.some((arg) => redactSecrets(arg.text) !== arg.text)) {
    const change = Object.entries(set).map(([name, value]) => (value === null ? `without ${name}` : value === true ? `with ${name}` : `with ${name} ${value}`));
    return `Rerun the same command ${change.join(" ")} ${why}`;
  }
  const command = [parsed.command, ...args.map((arg) => (arg.placeholder ? arg.text : shellQuote(arg.text)))].join(" ");
  return readsStdin(parsed) ? `Pipe the same input into \`${command}\` ${why}` : `Run \`${command}\` ${why}`;
}

export function requireDatabase(target: Target, parsed: ParsedArgs, usage: string): string {
  if (target.database) return target.database;
  throw usageError("no database selected", [
    `Pass -d <database> (\`${followUp(parsed, "databases", { database: false })}\` lists them) or set --database on the profile`,
    `usage: ${usage}`,
  ]);
}

/** SQL from one positional, `-` (stdin) or --file. */
export function sqlInput(parsed: ParsedArgs, usage: string): string {
  const file = flag(parsed, "--file");
  if (file !== undefined && parsed.positionals.length > 0) throw usageError("pass the SQL as an argument or --file, not both", [`usage: ${usage}`]);
  if (parsed.positionals.length > 1) {
    throw usageError(`unexpected argument '${parsed.positionals[1]}' - quote the whole statement as one argument`, [`usage: ${usage}`]);
  }
  let sql: string;
  if (file === "-" || (file === undefined && parsed.positionals[0] === "-")) {
    if (process.stdin.isTTY) throw usageError("no SQL on stdin", [`usage: ${usage}`]);
    sql = readFileSync(0, "utf-8");
  } else if (file !== undefined) {
    try {
      sql = readFileSync(file, "utf-8");
    } catch {
      throw usageError(`cannot read --file '${file}'`);
    }
  } else if (parsed.positionals[0] !== undefined) {
    sql = parsed.positionals[0];
  } else {
    throw usageError("missing SQL", [`usage: ${usage}`]);
  }
  if (sql.trim() === "") throw usageError("the SQL is empty", [`usage: ${usage}`]);
  return sql;
}

/** `db.table` or `table` (+ the session database). Backticks are optional. */
export function tableRef(raw: string, target: Target, parsed: ParsedArgs, usage: string): { database: string; table: string } {
  const parts = raw.split(".").map((p) => p.replace(/^`|`$/g, ""));
  if (parts.length === 2 && parts[0] && parts[1]) return { database: parts[0], table: parts[1] };
  if (parts.length === 1 && parts[0]) return { database: requireDatabase(target, parsed, usage), table: parts[0] };
  throw usageError(`invalid table '${raw}' - expected <table> or <database>.<table>`);
}
