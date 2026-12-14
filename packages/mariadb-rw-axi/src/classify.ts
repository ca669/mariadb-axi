import { usageError } from "../../core/src/errors.js";
import { mainVerb, statements, tokenize, topLevelWords, type Token } from "../../core/src/sql.js";

export interface Classification {
  verb: string;
  /** Why the statement cannot be undone; set only for irreversible ones. */
  irreversible?: string;
}

/** What CREATE OR REPLACE <object> loses with the existing object; views and routines hold no data. */
const REPLACE_LOSES: Record<string, string> = {
  table: "the existing table and its data",
  sequence: "the existing sequence and its data",
  database: "the existing database and its data",
  schema: "the existing schema and its data",
  user: "the existing account and its grants",
  role: "the existing role and its grants",
};

const isWordToken = (t: Token | undefined, text: string): boolean => t?.kind === "word" && t.text === text;

/** Index of the `for` that ends SET STATEMENT's assignments: outside parentheses and not NEXT/PREVIOUS VALUE FOR. -1 when none. */
function statementFor(statement: readonly Token[]): number {
  let depth = 0;
  for (let i = 0; i < statement.length; i++) {
    const t = statement[i]!;
    if (t.kind === "punct" && t.text === "(") depth++;
    else if (t.kind === "punct" && t.text === ")") depth--;
    else if (depth === 0 && isWordToken(t, "for")) {
      const sequenceValue = isWordToken(statement[i - 1], "value") && (isWordToken(statement[i - 2], "next") || isWordToken(statement[i - 2], "previous"));
      if (!sequenceValue) return i;
    }
  }
  return -1;
}

/** Decides whether a statement needs --confirm. Best effort: it gates mistakes, it is not a sandbox. */
export function classify(statement: readonly Token[]): Classification {
  const verb = mainVerb(statement) ?? "?";
  const words = topLevelWords(statement);
  switch (verb) {
    case "set": {
      // SET STATEMENT var=value [, ...] FOR <statement>: the inner statement decides.
      const inner = words[1] === "statement" ? statementFor(statement) : -1;
      return inner === -1 ? { verb } : classify(statement.slice(inner + 1));
    }
    case "create": {
      if (words[1] !== "or" || words[2] !== "replace") return { verb };
      const object = words[words[3] === "temporary" ? 4 : 3] ?? "";
      const loses = REPLACE_LOSES[object];
      return loses ? { verb, irreversible: `CREATE OR REPLACE ${object.toUpperCase()} drops ${loses}` } : { verb };
    }
    case "drop":
      return { verb, irreversible: `DROP ${(words[1] ?? "").toUpperCase()} removes the object and its data` };
    case "truncate":
      return { verb, irreversible: "TRUNCATE deletes every row" };
    case "delete":
    case "update":
      if (words.includes("where")) return { verb };
      return words.includes("join")
        ? { verb, irreversible: `multi-table ${verb.toUpperCase()} without WHERE affects every joined row` }
        : { verb, irreversible: `${verb.toUpperCase()} without WHERE affects every row` };
    case "replace":
      return { verb, irreversible: "REPLACE deletes the conflicting row first - ON DELETE CASCADE children go with it" };
    case "load":
      return words.includes("replace") ? { verb, irreversible: "LOAD DATA ... REPLACE deletes conflicting rows first" } : { verb };
    case "alter":
      if (words.some((w, i) => w === "truncate" && words[i + 1] === "partition")) return { verb, irreversible: "ALTER ... TRUNCATE PARTITION deletes the partition's rows" };
      if (words.some((w, i) => w === "discard" && words[i + 1] === "tablespace")) return { verb, irreversible: "ALTER ... DISCARD TABLESPACE deletes the tablespace file" };
      // ALTER COLUMN c DROP DEFAULT loses no data.
      return words.some((w, i) => w === "drop" && words[i + 1] !== "default")
        ? { verb, irreversible: "ALTER ... DROP removes a column; index; partition or constraint" }
        : { verb };
    case "purge":
      // PURGE {BINARY | MASTER} LOGS {TO 'file' | BEFORE <time>}
      return (words[1] === "binary" || words[1] === "master") && words[2] === "logs" ? { verb, irreversible: "PURGE ... LOGS deletes binary logs" } : { verb };
    case "reset":
      // RESET QUERY CACHE, SLAVE, ... stay reversible.
      return words[1] === "master" ? { verb, irreversible: "RESET MASTER deletes all binary logs" } : { verb };
    default:
      return { verb };
  }
}

export interface Readings {
  /** Irreversible if either reading is. */
  classification: Classification;
  /** The verb of every statement in either reading. */
  verbs: string[];
}

/**
 * Classifies `sql` read twice: executable comments (`/*!`, `/*M!`) as code, as a
 * server runs them, and as plain comments, as a server skips them when their
 * version gate is not met. `code` is the code reading's tokens (undefined when
 * it does not lex). A leading BOM is ignored.
 */
export function classifyReadings(sql: string, code: readonly Token[] | undefined): Readings {
  const asCode = code ? classify(code) : undefined;
  let asComment: Classification[] = [];
  try {
    asComment = routineAware(tokenize(sql.replace(/^\uFEFF/, ""), { backslashEscapes: true, executable: "comment" }).tokens).map(classify);
  } catch {
    // Unlexable as comments: the code reading decides.
  }
  const verbs = [...(asCode ? [asCode.verb] : []), ...asComment.map((c) => c.verb)];
  if (asCode?.irreversible) return { classification: asCode, verbs };
  const commentIrreversible = asComment.find((c) => c.irreversible);
  return { classification: commentIrreversible ?? asCode ?? asComment[0] ?? { verb: "?" }, verbs };
}

const ROUTINES = new Set(["procedure", "function", "trigger", "event"]);

/** Statements of `tokens`; a routine definition (BEGIN ...; ... END) is one. */
function routineAware(tokens: readonly Token[]): Token[][] {
  const list = statements(tokens);
  const first = list[0];
  if (first && mainVerb(first) === "create" && topLevelWords(first).some((w) => ROUTINES.has(w))) {
    return [tokens.filter((t) => !(t.kind === "punct" && t.text === ";"))];
  }
  return list;
}

/** Exactly one statement, tokenized. Routine bodies (BEGIN ...; ... END) count as one. `script` is the import command a refusal suggests. */
export function singleStatement(sql: string, script = "mariadb-rw-axi import <file.sql>"): Token[] {
  const list = routineAware(tokenize(sql).tokens);
  if (list.length === 0) throw usageError("the SQL is empty");
  if (list.length > 1) throw usageError(`exec runs one statement per call (got ${list.length})`, [`Run a multi-statement script with \`${script}\``]);
  return list[0]!;
}
