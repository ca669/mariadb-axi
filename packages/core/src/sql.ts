import { AxiError, axiError, usageError } from "./errors.js";

export type TokenKind = "word" | "ident" | "string" | "number" | "var" | "punct";

export interface Token {
  kind: TokenKind;
  /** Lower-cased for words; raw text otherwise. */
  text: string;
}

export interface Tokens {
  tokens: Token[];
  /** `/*! ... *\/` or `/*M! ... *\/` executable comment seen; its body is tokenized as code. */
  executableComment: boolean;
}

export interface TokenizeOptions {
  /** MariaDB default; off under sql_mode NO_BACKSLASH_ESCAPES. */
  backslashEscapes: boolean;
  /** sql_mode ANSI_QUOTES (part of ORACLE): `"..."` is an identifier that only a doubled quote escapes. */
  ansiQuotes?: boolean;
  /** sql_mode MSSQL: `[...]` is an identifier that only a doubled `]]` escapes. */
  msBrackets?: boolean;
  /**
   * `/*! ... *\/` and `/*M! ... *\/` bodies: "code" (default) as the server runs them,
   * "comment" as a server skips them when their version gate is not met.
   */
  executable?: "code" | "comment";
}

const isWordChar = (c: string): boolean => /[A-Za-z0-9_$]/.test(c) || c > "\u007f";
/** The server's whitespace is ASCII only; U+00A0 and friends are identifier characters. */
const isSpace = (c: string): boolean => /[ \t\n\v\f\r]/.test(c);
const isDigit = (c: string | undefined): boolean => c !== undefined && c >= "0" && c <= "9";

/**
 * Lexes MariaDB just far enough to classify statements: comments are dropped,
 * quoted text becomes one opaque token, keywords become lower-cased words.
 * Throws on unterminated quotes or comments instead of guessing.
 */
export function tokenize(sql: string, options: TokenizeOptions = { backslashEscapes: true }): Tokens {
  if (sql.includes("\0")) throw usageError("SQL contains a NUL byte");
  const tokens: Token[] = [];
  let executableComment = false;
  let inExecutable = false;
  const n = sql.length;
  let i = 0;

  const identQuote = (quote: string): boolean => quote === "`" || (quote === '"' && options.ansiQuotes === true);

  const skipQuoted = (quote: string): number => {
    let j = i + 1;
    while (j < n) {
      const c = sql[j]!;
      if (c === "\\" && options.backslashEscapes && !identQuote(quote)) {
        j += 2;
        continue;
      }
      if (c === quote) {
        if (sql[j + 1] === quote) {
          j += 2;
          continue;
        }
        return j + 1;
      }
      j++;
    }
    throw usageError(`unterminated ${identQuote(quote) ? "quoted identifier" : "string"} in SQL`);
  };

  while (i < n) {
    const c = sql[i]!;
    const next = sql[i + 1];
    if (isSpace(c)) {
      i++;
      continue;
    }
    // `--` starts a comment only before the end, a control character or a space, exactly as the server reads it.
    if (c === "#" || (c === "-" && next === "-" && (i + 2 >= n || /[ \x00-\x1f\x7f]/.test(sql[i + 2]!)))) {
      const eol = sql.indexOf("\n", i);
      i = eol === -1 ? n : eol + 1;
      continue;
    }
    if (inExecutable && c === "*" && next === "/") {
      inExecutable = false;
      i += 2;
      continue;
    }
    if (c === "/" && next === "*") {
      // `/*!` and `/*M!` (MariaDB-only, upper case only): the server runs the body.
      const markerLength = sql[i + 2] === "!" ? 1 : sql[i + 2] === "M" && sql[i + 3] === "!" ? 2 : 0;
      if (markerLength > 0) executableComment = true;
      if (markerLength > 0 && options.executable !== "comment") {
        if (inExecutable) throw usageError("nested executable comment in SQL");
        inExecutable = true;
        i += 2 + markerLength;
        while (i < n && /[0-9]/.test(sql[i]!)) i++;
        continue;
      }
      // Anything else, optimizer hints `/*+ ... *\/` and `/*m! ... *\/` included, is a plain comment.
      const end = sql.indexOf("*/", i + 2);
      if (end === -1) throw usageError("unterminated comment in SQL");
      i = end + 2;
      continue;
    }
    if (c === "'" || (c === '"' && !identQuote(c))) {
      const end = skipQuoted(c);
      tokens.push({ kind: "string", text: sql.slice(i, end) });
      i = end;
      continue;
    }
    if (identQuote(c)) {
      const end = skipQuoted(c);
      tokens.push({ kind: "ident", text: sql.slice(i, end) });
      i = end;
      continue;
    }
    if (c === "[" && options.msBrackets) {
      let j = i + 1;
      for (;;) {
        const close = sql.indexOf("]", j);
        if (close === -1) throw usageError("unterminated [ identifier in SQL");
        if (sql[close + 1] !== "]") {
          j = close + 1;
          break;
        }
        j = close + 2;
      }
      tokens.push({ kind: "ident", text: sql.slice(i, j) });
      i = j;
      continue;
    }
    if (c === "@") {
      let j = i + 1;
      if (sql[j] === "@") j++;
      if (sql[j] === "'" || sql[j] === '"' || sql[j] === "`") {
        const save = i;
        i = j;
        j = skipQuoted(sql[j]!);
        i = save;
      } else {
        while (j < n && (isWordChar(sql[j]!) || sql[j] === ".")) j++;
      }
      tokens.push({ kind: "var", text: sql.slice(i, j).toLowerCase() });
      i = j;
      continue;
    }
    if (isDigit(c) || (c === "." && isDigit(next))) {
      const { end, kind } = numberOrWord(sql, i);
      tokens.push({ kind, text: kind === "word" ? sql.slice(i, end).toLowerCase() : sql.slice(i, end) });
      i = end;
      continue;
    }
    if (isWordChar(c)) {
      let j = i + 1;
      while (j < n && isWordChar(sql[j]!)) j++;
      tokens.push({ kind: "word", text: sql.slice(i, j).toLowerCase() });
      i = j;
      continue;
    }
    tokens.push({ kind: "punct", text: c });
    i++;
  }
  if (inExecutable) throw usageError("unterminated executable comment in SQL");
  return { tokens, executableComment };
}

const isHex = (c: string): boolean => /[0-9a-fA-F]/.test(c);
const isBinary = (c: string): boolean => c === "0" || c === "1";

/** End of the exponent `e[+-]digits` at `at`, or `at` when there is none. */
function exponentEnd(sql: string, at: number): number {
  if (sql[at] !== "e" && sql[at] !== "E") return at;
  const k = sql[at + 1] === "+" || sql[at + 1] === "-" ? at + 2 : at + 1;
  if (!isDigit(sql[k])) return at;
  let j = k;
  while (isDigit(sql[j])) j++;
  return j;
}

/**
 * The token at a digit or `.digit`, read as the server does (scan_ident_start):
 * - digits straight into identifier characters are one word (`1into`, `1abc`);
 * - an exponent (`1e0`, `1e-5`) or a `.` (`1.`, `1.5`, `.5`, `1.5e3`) ends the number,
 *   and a word right after it is a new token (`1e0for`, `1.lock`, `.5for`);
 * - `0x`/`0b` literals are numbers only when every identifier character after the prefix is a hex/binary digit (`0x1fg` is a word).
 */
function numberOrWord(sql: string, start: number): { end: number; kind: "number" | "word" } {
  let run = start;
  while (run < sql.length && isWordChar(sql[run]!)) run++;
  if (sql[start] === "0" && (sql[start + 1] === "x" || sql[start + 1] === "X" || sql[start + 1] === "b" || sql[start + 1] === "B")) {
    const digits = sql.slice(start + 2, run);
    const valid = /[xX]/.test(sql[start + 1]!) ? isHex : isBinary;
    return { end: run, kind: digits.length > 0 && [...digits].every(valid) ? "number" : "word" };
  }
  let j = start;
  while (isDigit(sql[j])) j++;
  if (sql[j] === ".") {
    j++;
    while (isDigit(sql[j])) j++;
    return { end: exponentEnd(sql, j), kind: "number" };
  }
  const exponent = exponentEnd(sql, j);
  if (exponent > j) return { end: exponent, kind: "number" };
  return j < run ? { end: run, kind: "word" } : { end: j, kind: "number" };
}

/** Split on `;` into non-empty statements (token lists). */
export function statements(tokens: readonly Token[]): Token[][] {
  const result: Token[][] = [[]];
  for (const token of tokens) {
    if (token.kind === "punct" && token.text === ";") result.push([]);
    else result[result.length - 1]!.push(token);
  }
  return result.filter((s) => s.length > 0);
}

const isWord = (t: Token | undefined, ...words: string[]): boolean => t?.kind === "word" && words.includes(t.text);
const isPunct = (t: Token | undefined, text: string): boolean => t?.kind === "punct" && t.text === text;

/** Index just past the balanced parenthesis group starting at `open`. */
function skipGroup(tokens: readonly Token[], open: number): number {
  let depth = 0;
  for (let i = open; i < tokens.length; i++) {
    if (isPunct(tokens[i], "(")) depth++;
    else if (isPunct(tokens[i], ")") && --depth === 0) return i + 1;
  }
  return tokens.length;
}

/**
 * The verb that decides what a statement does: the first word, skipping
 * leading parentheses and a WITH clause's CTE definitions
 * (`WITH x AS (...) DELETE ...` is a DELETE).
 */
export function mainVerb(statement: readonly Token[]): string | undefined {
  let i = 0;
  while (isPunct(statement[i], "(")) i++;
  if (!isWord(statement[i], "with")) return statement[i]?.kind === "word" ? statement[i]!.text : undefined;
  i++;
  if (isWord(statement[i], "recursive")) i++;
  for (;;) {
    i++; // CTE name
    if (isPunct(statement[i], "(")) i = skipGroup(statement, i);
    if (!isWord(statement[i], "as")) return undefined;
    i++;
    if (!isPunct(statement[i], "(")) return undefined;
    i = skipGroup(statement, i);
    if (!isPunct(statement[i], ",")) break;
    i++;
  }
  while (isPunct(statement[i], "(")) i++;
  return statement[i]?.kind === "word" ? statement[i]!.text : undefined;
}

/** Words at parenthesis depth 0 - the statement's own clauses, not subqueries. */
export function topLevelWords(statement: readonly Token[]): string[] {
  const words: string[] = [];
  let depth = 0;
  for (const t of statement) {
    if (isPunct(t, "(")) depth++;
    else if (isPunct(t, ")")) depth--;
    else if (depth === 0 && t.kind === "word") words.push(t.text);
  }
  return words;
}

export const READ_VERBS = ["select", "with", "values", "show", "desc", "describe", "explain", "checksum"] as const;
const READ_MAIN_VERBS = new Set(["select", "values"]);

/** Words refused anywhere in a read-only statement, with the reason shown to the agent. */
const DENIED_WORDS: Record<string, string> = {
  into: "INTO writes files (OUTFILE/DUMPFILE) or variables",
  outfile: "OUTFILE writes a file on the server",
  dumpfile: "DUMPFILE writes a file on the server",
  lock: "LOCK IN SHARE MODE takes row locks",
  analyze: "ANALYZE executes the statement - the explain --analyze command runs a SELECT read-only and time-capped",
  analyse: "ANALYSE executes the statement - the explain --analyze command runs a SELECT read-only and time-capped",
};

/** Built-in functions refused when called; as plain names (a column called sleep) they are fine. */
const DENIED_CALLS: Record<string, string> = {
  load_file: "LOAD_FILE reads files from the server host",
  sleep: "SLEEP holds a connection",
  benchmark: "BENCHMARK burns server CPU",
  get_lock: "GET_LOCK takes a named lock",
  release_lock: "RELEASE_LOCK releases a named lock",
  release_all_locks: "RELEASE_ALL_LOCKS releases named locks",
  master_pos_wait: "it blocks waiting on replication",
  master_gtid_wait: "it blocks waiting on replication",
  wsrep_sync_wait_upto_gtid: "it blocks waiting on replication",
  nextval: "NEXTVAL advances a sequence",
  setval: "SETVAL changes a sequence",
};

/** Statements the server refuses to EXPLAIN inside a read-only transaction. */
const WRITE_VERBS = new Set(["insert", "update", "delete", "replace"]);

// Loadable functions that change server state and run inside a read-only transaction:
// lib_mysqludf_sys runs commands and sets variables, Spider runs SQL on other connections,
// CONNECT writes files, Mroonga runs Groonga commands.
const DENIED_FUNCTIONS = new Set([
  "sys_exec",
  "sys_eval",
  "sys_set",
  "spider_direct_sql",
  "spider_bg_direct_sql",
  "spider_copy_tables",
  "spider_flush_table_mon_cache",
  "spider_ping_table",
  "jfile_make",
  "bfile_make",
  "jfile_convert",
  "jfile_bjson",
  "bfile_bjson",
  "mroonga_command",
]);

// CONNECT functions that read files on the server host, like LOAD_FILE.
const FILE_READING_FUNCTIONS = new Set(["json_file", "jbin_file"]);

/** Why calling `name(...)` is refused. Quoted names count: `` `sleep`(1) `` still calls SLEEP. */
function deniedCall(name: string): string | undefined {
  const fn = name.toLowerCase();
  if (DENIED_CALLS[fn]) return DENIED_CALLS[fn];
  if (DENIED_FUNCTIONS.has(fn)) return `${fn}() is a loadable function that can change server state`;
  if (FILE_READING_FUNCTIONS.has(fn)) return `${fn}() is a loadable function that reads files from the server host`;
  return undefined;
}

/** The bare name of a word, `ident`, (ANSI_QUOTES) "ident" or (MSSQL) [ident] token. */
function callName(t: Token): string | undefined {
  if (t.kind === "word") return t.text;
  if (t.kind !== "ident" && t.kind !== "string") return undefined;
  const open = t.text[0]!;
  const close = open === "[" ? "]" : open;
  if (t.text.length < 2 || t.text[t.text.length - 1] !== close) return undefined;
  return t.text.slice(1, -1).replaceAll(close + close, close);
}

export interface ReadOnlyOptions {
  /** Extra suggestion appended to refusals (e.g. where writes can go instead). */
  writeHint?: string;
}

function refuse(reason: string, options: ReadOnlyOptions): never {
  throw axiError(`refused by the read-only guard - ${reason}`, "READ_ONLY", [
    "Read-only accepts one SELECT, WITH ... SELECT, VALUES, SHOW, DESC or EXPLAIN statement",
    ...(options.writeHint ? [options.writeHint] : []),
  ]);
}

function checkReadOnly(sql: string, lex: TokenizeOptions, options: ReadOnlyOptions): void {
  const { tokens, executableComment } = tokenize(sql, lex);
  if (executableComment) refuse("executable comments (/*! ... */ and /*M! ... */) are not allowed", options);
  const list = statements(tokens);
  if (list.length === 0) throw usageError("the SQL is empty");
  if (list.length > 1) refuse(`one statement per call (got ${list.length})`, options);
  const statement = list[0]!;

  let i = 0;
  while (isPunct(statement[i], "(")) i++;
  const first = statement[i];
  if (isWord(first, "analyze", "analyse")) {
    // ANALYZE [LOCAL | NO_WRITE_TO_BINLOG] TABLE t; any other ANALYZE runs the statement it wraps.
    const k = isWord(statement[i + 1], "local", "no_write_to_binlog") ? i + 2 : i + 1;
    refuse(isWord(statement[k], "table", "tables") ? "ANALYZE TABLE rewrites table statistics" : DENIED_WORDS["analyze"]!, options);
  }
  if (isWord(first, "set") && isWord(statement[i + 1], "statement")) {
    refuse("SET STATEMENT ... FOR changes session variables (max_statement_time; tx_read_only) for the statement", options);
  }
  if (first?.kind !== "word" || !(READ_VERBS as readonly string[]).includes(first.text)) {
    refuse(`${first ? `'${first.text.toUpperCase()}'` : "this"} statements are not allowed`, options);
  }
  if (first.text === "checksum" && !isWord(statement[i + 1], "table")) refuse("only CHECKSUM TABLE is a read", options);
  if (first.text === "explain" || first.text === "desc" || first.text === "describe") {
    // EXPLAIN [EXTENDED | PARTITIONS | FORMAT = x] <statement>; DESC <table> has an identifier here instead.
    let k = i + 1;
    if (isWord(statement[k], "extended", "partitions")) k++;
    else if (isWord(statement[k], "format")) k += isPunct(statement[k + 1], "=") ? 3 : 2;
    const target = statement[k];
    if (target?.kind === "word" && WRITE_VERBS.has(target.text)) {
      refuse(`EXPLAIN ${target.text.toUpperCase()} needs a write session - explain the matching SELECT instead`, options);
    }
  }
  if (first.text === "with") {
    const verb = mainVerb(statement);
    if (!verb || !READ_MAIN_VERBS.has(verb)) refuse(`WITH ... ${verb ? verb.toUpperCase() : "?"} is not a read`, options);
  }
  for (let j = 0; j < statement.length; j++) {
    const t = statement[j]!;
    if (isPunct(statement[j + 1], "(")) {
      const name = callName(t);
      const denied = name === undefined ? undefined : deniedCall(name);
      if (denied) refuse(denied, options);
    }
    // Oracle mode: seq.nextval without parentheses, quoted names included.
    if (isPunct(statement[j - 1], ".") && callName(t)?.toLowerCase() === "nextval") refuse(DENIED_CALLS["nextval"]!, options);
    if (t.kind !== "word") continue;
    // SHOW ANALYZE FOR <id> (10.9+) reads another connection's plan.
    const denied = first.text === "show" && t.text === "analyze" ? undefined : DENIED_WORDS[t.text];
    if (denied) refuse(denied, options);
    if (t.text === "for" && isWord(statement[j + 1], "update", "share")) {
      refuse(`FOR ${statement[j + 1]!.text.toUpperCase()} takes row locks`, options);
    }
    if (t.text === "next" && isWord(statement[j + 1], "value") && isWord(statement[j + 2], "for")) {
      refuse("NEXT VALUE FOR advances a sequence", options);
    }
  }
}

/**
 * Throws READ_ONLY unless `sql` is a single read statement. It must pass
 * with and without backslash escapes, under ANSI_QUOTES and with MSSQL
 * brackets, so a server running NO_BACKSLASH_ESCAPES, ANSI_QUOTES (sql_mode
 * ORACLE) or sql_mode MSSQL cannot see a statement the guard did not.
 */
export function assertReadOnly(sql: string, options: ReadOnlyOptions = {}): void {
  checkReadOnly(sql, { backslashEscapes: true }, options);
  const quoteError = "a backslash-escaped quote (\\' or \\\") reads differently under NO_BACKSLASH_ESCAPES - double the quote instead ('O''Brien')";
  const modes: Array<[TokenizeOptions, string]> = [
    [{ backslashEscapes: false }, quoteError],
    [{ backslashEscapes: true, ansiQuotes: true }, quoteError],
    [{ backslashEscapes: true, msBrackets: true }, "an unbalanced [ reads as an identifier under sql_mode MSSQL - put it in quotes"],
  ];
  for (const [lex, unterminated] of modes) {
    try {
      checkReadOnly(sql, lex, options);
    } catch (error) {
      // Lexes in the default mode but not in this one.
      if (error instanceof AxiError && error.code === "VALIDATION_ERROR" && /unterminated/.test(error.message)) throw usageError(unterminated);
      throw error;
    }
  }
}

/** Quote an identifier with backticks. */
export function quoteIdent(name: string): string {
  return `\`${name.replace(/`/g, "``")}\``;
}
