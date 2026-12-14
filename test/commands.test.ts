import { readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { decode } from "@toon-format/toon";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { helpBlock } from "../packages/core/src/render.js";
import { fake, resetFake, type Reply } from "./fake-mysql.js";
import { ro, rw, useTestEnv } from "./helpers.js";

vi.mock("mysql2", async () => ({ default: (await import("./fake-mysql.js")).default }));

// sqlInput() reads `-` with readFileSync(0); withStdin() answers it.
const stdin = vi.hoisted(() => ({ text: undefined as string | undefined }));
vi.mock("node:fs", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs")>();
  const readFileSync = ((path: Parameters<typeof fs.readFileSync>[0], ...rest: unknown[]) =>
    path === 0 && stdin.text !== undefined ? stdin.text : (fs.readFileSync as (...args: unknown[]) => unknown)(path, ...rest)) as typeof fs.readFileSync;
  return { ...fs, default: { ...fs, readFileSync }, readFileSync };
});

/** Runs `fn` with `text` on stdin, for process.stdin streams and readFileSync(0) alike. */
async function withStdin<T>(text: string, fn: () => Promise<T>): Promise<T> {
  const original = Object.getOwnPropertyDescriptor(process, "stdin")!;
  Object.defineProperty(process, "stdin", { value: Object.defineProperty(Readable.from([text]), "isTTY", { value: false }), configurable: true });
  stdin.text = text;
  try {
    return await fn();
  } finally {
    stdin.text = undefined;
    Object.defineProperty(process, "stdin", original);
  }
}

beforeEach(() => {
  useTestEnv();
  resetFake();
});

const answer = (map: Record<string, Reply>) => (sql: string) => Object.entries(map).find(([prefix]) => sql.startsWith(prefix))?.[1];
const sqls = () => fake.calls.map((c) => c.sql);

describe("query", () => {
  it("runs in a read-only session with a time cap and one statement per connection", async () => {
    fake.responder = answer({ "SELECT id": { columns: ["id", "total"], types: [3, 246], rows: [[1, "9.90"], [2, "15.00"]] } });
    const { stdout, exitCode } = await ro("query", "SELECT id, total FROM orders");
    expect(exitCode).toBe(0);
    expect(sqls()).toEqual(["SET SESSION tx_read_only = ON, SESSION max_statement_time = ?", "START TRANSACTION READ ONLY", "SELECT id, total FROM orders"]);
    // max_statement_time is in seconds.
    expect(fake.calls[0]!.values).toEqual([30]);
    expect(fake.connections[0]!.options).toMatchObject({ multipleStatements: false, user: "agent", password: "s3cret", database: "shop" });
    expect(stdout).toContain("result[2]{id,total}:\n  1,9.9\n  2,15");
    expect(fake.connections[0]!.ended).toBe(true);
  });

  it("refuses writes before connecting", async () => {
    const { stdout, exitCode } = await ro("query", "DELETE FROM orders");
    expect(exitCode).toBe(2);
    expect(stdout).toContain("code: READ_ONLY");
    expect(fake.connections).toHaveLength(0);
  });

  it("counts the rows past the cap and names the --limit that shows them all", async () => {
    fake.responder = answer({ SELECT: { columns: ["id"], rows: [[1], [2], [3], [4]] } });
    const { stdout } = await ro("query", "SELECT id FROM orders", "--limit", "2");
    expect(stdout).toContain("rows: 2 of 4 shown");
    expect(stdout).toContain("Run `mariadb-axi query 'SELECT id FROM orders' --limit 4` to see all rows, or narrow with WHERE");
    expect(stdout).toContain("result[2]{id}:\n  1\n  2\n");
  });

  it("stops counting past the maximum and suggests aggregating", async () => {
    fake.responder = answer({ SELECT: { columns: ["id"], rows: Array.from({ length: 1200 }, (_, i) => [i]) } });
    const { stdout } = await ro("query", "SELECT id FROM orders");
    expect(stdout).toContain("rows: 50 of more than 1000 shown");
    expect(stdout).toContain("aggregate (COUNT; GROUP BY; GROUP_CONCAT)");
    expect(fake.connections[0]!.destroyed).toBe(true);
  });

  it("stops reading at --limit 1000 without a total", async () => {
    fake.responder = answer({ SELECT: { columns: ["id"], rows: Array.from({ length: 1001 }, (_, i) => [i]) } });
    const { stdout } = await ro("query", "SELECT id FROM orders", "--limit", "1000");
    expect(stdout).toContain("rows: 1000 shown - more rows exist (limit 1000)");
    expect(stdout).toContain("raise --limit");
    expect(fake.connections[0]!.destroyed).toBe(true);
  });

  it("honours --timeout and -d", async () => {
    fake.responder = answer({ SELECT: { columns: ["n"], rows: [[1]] } });
    await ro("query", "SELECT 1 AS n", "--timeout", "5", "-d", "other");
    expect(fake.calls[0]!.values).toEqual([5]);
    expect(fake.connections[0]!.options["database"]).toBe("other");
  });

  it("maps a server timeout to TIMEOUT", async () => {
    fake.responder = answer({ SELECT: { error: { errno: 1969, sqlMessage: "Query execution was interrupted (max_statement_time exceeded)" } } });
    const { stdout, exitCode } = await ro("query", "SELECT 1");
    expect(exitCode).toBe(1);
    expect(stdout).toContain("error: query exceeded the time limit\ncode: TIMEOUT");
    expect(stdout).toContain("Raise --timeout <seconds> only on a database you own");
  });

  it("checks the server version before setting up the session", async () => {
    fake.responder = answer({ SELECT: { columns: ["1"], rows: [[1]] } });
    expect((await ro("query", "SELECT 1")).exitCode).toBe(0);
    expect(fake.versionChecks).toBe(1);
  });

  it("strips the sql_mode flags that change lexing from read sessions only", async () => {
    fake.sqlMode = "MSSQL,ANSI_QUOTES,NO_BACKSLASH_ESCAPES,STRICT_TRANS_TABLES";
    fake.responder = answer({ SELECT: { columns: ["1"], rows: [[1]] }, UPDATE: { ok: { affectedRows: 1, info: "Rows matched: 1  Changed: 1  Warnings: 0" } } });
    expect((await ro("query", "SELECT 1")).exitCode).toBe(0);
    expect(fake.calls[0]).toEqual({ sql: "SET SESSION tx_read_only = ON, SESSION sql_mode = ?, SESSION max_statement_time = ?", values: ["STRICT_TRANS_TABLES", 30] });
    fake.calls = [];
    expect((await rw("exec", "UPDATE orders SET status = 'paid' WHERE id = 1")).exitCode).toBe(0);
    expect(sqls().some((sql) => sql.includes("sql_mode"))).toBe(false);
  });

  it("leaves a sql_mode without lexing flags alone", async () => {
    fake.sqlMode = "ONLY_FULL_GROUP_BY,PIPES_AS_CONCAT";
    fake.responder = answer({ SELECT: { columns: ["1"], rows: [[1]] } });
    expect((await ro("query", "SELECT 1")).exitCode).toBe(0);
    expect(sqls()[0]).toBe("SET SESSION tx_read_only = ON, SESSION max_statement_time = ?");
  });

  it("refuses MySQL before setting up the session", async () => {
    fake.serverVersion = "5.7.44";
    const { stdout, exitCode } = await ro("query", "SELECT 1");
    expect(exitCode).toBe(1);
    expect(stdout).toContain("error: the server is 5.7.44 - mariadb-axi supports MariaDB 10.11 to 11.x\ncode: SQL_ERROR");
    expect(stdout).toContain("For MySQL use mysql-axi");
    expect(fake.calls).toEqual([]);
    expect(fake.connections[0]!.destroyed).toBe(true);
  });

  it.each(["10.6.21-MariaDB", "10.1.48-MariaDB-0+deb9u2", "12.0.2-MariaDB", "12.1.1-MariaDB-ubu2404"])("refuses MariaDB %s, outside 10.11 to 11.x", async (version) => {
    fake.serverVersion = version;
    const { stdout, exitCode } = await rw("query", "SELECT 1");
    expect(exitCode).toBe(1);
    expect(stdout).toContain(`error: the server is ${version} - mariadb-rw-axi supports MariaDB 10.11 to 11.x`);
    expect(stdout).not.toContain("mysql-axi");
    expect(fake.calls).toEqual([]);
  });

  it.each(["10.11.20-MariaDB", "11.4.5-MariaDB-ubu2404", "11.8.3-MariaDB"])("accepts MariaDB %s", async (version) => {
    fake.serverVersion = version;
    fake.responder = answer({ SELECT: { columns: ["1"], rows: [[1]] } });
    expect((await ro("query", "SELECT 1")).exitCode).toBe(0);
  });

  it("hints at renamed flags", async () => {
    const { stdout, exitCode } = await ro("query", "SELECT 1", "--max", "5");
    expect(exitCode).toBe(2);
    expect(stdout).toContain("--max is not supported here; use --limit instead");
  });
});

describe("bare SQL", () => {
  it("runs as query", async () => {
    fake.responder = answer({ "SHOW TABLES": { columns: ["Tables_in_shop"], rows: [["orders"]] } });
    const { stdout, exitCode } = await ro("SHOW TABLES;", "--limit", "5");
    expect(exitCode).toBe(0);
    expect(stdout).toContain("orders");
    expect(sqls()).toContain("SHOW TABLES;");
  });

  it("still meets the read-only guard", async () => {
    const { stdout, exitCode } = await ro("DELETE FROM orders WHERE id = 1");
    expect(exitCode).toBe(2);
    expect(stdout).toContain("code: READ_ONLY");
    expect(fake.connections).toHaveLength(0);
  });

  it("points writes in the write tool to exec", async () => {
    const { stdout, exitCode } = await rw("UPDATE orders SET status = 'paid' WHERE id = 1");
    expect(exitCode).toBe(2);
    expect(stdout).toContain("mariadb-rw-axi exec");
    expect(fake.connections).toHaveLength(0);
  });

  it("leaves commands and non-SQL words alone", async () => {
    expect((await ro("hello world")).stdout).toContain("unknown command 'hello world'");
    expect((await ro("SELECT")).stdout).toContain("unknown command 'SELECT'");
  });
});

describe("flag placement", () => {
  it("accepts connection flags before the command or the bare SQL", async () => {
    fake.responder = answer({ "SHOW TABLES": { columns: ["Tables_in_shop"], rows: [["orders"]] } });
    expect((await ro("--limit", "5", "query", "SHOW TABLES")).stdout).toContain("orders");
    expect((await ro("-d", "shop", "SHOW TABLES")).stdout).toContain("orders");
  });

  it("puts them after the subcommand's arguments, so its own parser reads them", async () => {
    const drop = await rw("-p", "nope", "db", "drop", "x");
    expect(drop.exitCode).toBe(2);
    expect(drop.stdout).toContain("no profile 'nope'");
    expect((await ro("--profile", "dev", "auth", "logout")).stdout).toContain("no such profile (no-op)");
  });

  it("takes -p for --profile", async () => {
    delete process.env["MARIADB_AXI_URL"];
    const { stdout, exitCode } = await ro("query", "SELECT 1", "-p", "nope");
    expect(exitCode).not.toBe(0);
    expect(stdout).not.toContain("unknown flag");
    expect(stdout).toContain("nope");
  });
});

describe("hints carry the invocation", () => {
  // -p wins over the *_URL connection of the test env.
  beforeEach(() => {
    const config = { profiles: { staging: { host: "127.0.0.1", port: 3306, user: "agent", password: false } } };
    for (const prefix of ["MARIADB_AXI", "MARIADB_RW_AXI"]) writeFileSync(join(process.env[`${prefix}_CONFIG_DIR`]!, "config.json"), JSON.stringify(config));
  });
  const help = (stdout: string) => stdout.slice(stdout.indexOf("help["));

  it("follow-ups keep -p and -d", async () => {
    fake.responder = answer({
      "SELECT s.SCHEMA_NAME": { columns: ["name", "tables", "bytes"], rows: [["shop", 2, 0], ["shop_test", 0, 0]] },
      "SELECT TABLE_NAME AS name, TABLE_TYPE": { columns: ["name", "type", "rows_est", "data", "idx"], rows: [["orders", "BASE TABLE", 1, 0, 0], ["customers", "BASE TABLE", 1, 0, 0]] },
    });
    expect(help((await ro("databases", "-p", "staging", "--limit", "1")).stdout)).toBe(
      "help[2]:\n  - Showing 1 of 2 - Run `mariadb-axi databases -p staging --limit 2` to list all\n  - Run `mariadb-axi tables -d <database> -p staging` to list its tables\n",
    );
    expect(help((await ro("-p", "staging", "tables", "-d", "shop", "--limit=1")).stdout)).toBe(
      "help[2]:\n  - Showing 1 of 2 - Run `mariadb-axi tables -d shop --limit 2 -p staging` to list all\n  - Run `mariadb-axi describe <table> -p staging -d shop` for columns; indexes and foreign keys\n",
    );
  });

  it("errors name the same connection", async () => {
    expect((await ro("tables", "-p", "staging")).stdout).toContain("(`mariadb-axi databases -p staging` lists them)");
    fake.responder = answer({ "SELECT TABLE_NAME AS name, TABLE_TYPE": { columns: ["name"], rows: [] }, "SELECT 1 FROM": { columns: ["1"], rows: [] } });
    expect((await ro("tables", "-p", "staging", "-d", "nowhere")).stdout).toContain("Run `mariadb-axi databases -p staging`");
    fake.responder = answer({ "SELECT TABLE_TYPE": { columns: ["type"], rows: [] }, "SELECT TABLE_NAME AS name FROM": { columns: ["name"], rows: [] } });
    expect((await ro("describe", "order items", "-p", "staging", "-d", "shop")).stdout).toContain("Run `mariadb-axi find 'order items' -p staging -d shop`");
    fake.responder = answer({ SELECT: { error: { errno: 1969, sqlMessage: "Query execution was interrupted (max_statement_time exceeded)" } } });
    expect((await ro("query", "SELECT 1", "-p", "staging", "-d", "shop")).stdout).toContain(
      'help[2]:\n  - Check the plan with `mariadb-axi explain "<select>" -p staging -d shop` and narrow the query to an indexed WHERE\n  - Raise --timeout',
    );
  });

  it("find without a match reruns without -d", async () => {
    fake.responder = answer({ "SELECT TABLE_SCHEMA AS db, TABLE_NAME AS name": { columns: ["db"], rows: [] }, "SELECT TABLE_SCHEMA AS db, TABLE_NAME AS tbl": { columns: ["db"], rows: [] } });
    expect((await ro("find", "vin", "-p", "staging", "--database=shop")).stdout).toContain("Run `mariadb-axi find vin -p staging` to search every database");
  });

  it("reruns repeat the SQL quoted for the shell, or the --file it came from", async () => {
    fake.responder = answer({ SELECT: { columns: ["id"], rows: [[1], [2], [3], [4]] } });
    expect((await ro("-p", "staging", "SELECT id FROM orders WHERE status = 'paid'", "--limit", "2")).stdout).toContain(
      "Run `mariadb-axi query 'SELECT id FROM orders WHERE status = '\\''paid'\\''' --limit 4 -p staging` to see all rows",
    );
    const file = join(process.env["MARIADB_AXI_CONFIG_DIR"]!, "report.sql");
    writeFileSync(file, "SELECT id FROM orders");
    expect((await ro("query", "--file", file, "--limit", "2")).stdout).toContain(`Run \`mariadb-axi query --file ${file} --limit 4\` to see all rows`);
    expect((await ro("query", "SELECT id FROM orders WHERE password = 'hunter2'", "--limit", "2")).stdout).toContain("Rerun the same command with --limit 4 to see all rows");
  });

  it("mariadb-rw-axi previews give the full command with --confirm", async () => {
    expect((await rw("exec", "DELETE FROM orders", "-p", "staging", "-d", "shop")).stdout).toContain(
      "Nothing was run. Run `mariadb-rw-axi exec 'DELETE FROM orders' -p staging -d shop --confirm` to execute",
    );
    const fix = join(process.env["MARIADB_RW_AXI_CONFIG_DIR"]!, "fix.sql");
    writeFileSync(fix, "TRUNCATE TABLE sessions");
    expect((await rw("exec", "--file", fix)).stdout).toContain(`Run \`mariadb-rw-axi exec --file ${fix} --confirm\` to execute`);
    expect((await rw("import", fix, "-p", "staging", "-d", "shop")).stdout).toContain(`Run \`mariadb-rw-axi import ${fix} -p staging -d shop --confirm\` to import`);
    fake.responder = answer({ "SELECT COUNT": { columns: ["tables", "bytes"], rows: [[3, 49152]] } });
    expect((await rw("db", "drop", "shop_test", "-p", "staging")).stdout).toContain("Run `mariadb-rw-axi db drop shop_test -p staging --confirm` to drop it");
  });

  it("mariadb-rw-axi suggestions keep -p and -d", async () => {
    expect((await rw("query", "DELETE FROM orders", "-p", "staging", "-d", "shop")).stdout).toContain('Writes go through `mariadb-rw-axi exec "<sql>" -p staging -d shop`');
    expect((await rw("exec", "DELETE FROM a WHERE id = 1; DELETE FROM b WHERE id = 1", "-p", "staging", "-d", "shop")).stdout).toContain(
      "Run a multi-statement script with `mariadb-rw-axi import <file.sql> -p staging -d shop`",
    );
    const script = join(process.env["MARIADB_RW_AXI_CONFIG_DIR"]!, "two.sql");
    writeFileSync(script, "DELETE FROM a WHERE id = 1; DELETE FROM b WHERE id = 1");
    expect((await rw("exec", "--file", script, "-p", "staging")).stdout).toContain(`Run a multi-statement script with \`mariadb-rw-axi import ${script} -p staging\``);
    fake.responder = answer({ "SELECT 1 FROM": { columns: ["1"], rows: [] }, CREATE: { ok: {} } });
    expect((await rw("db", "create", "shop_test", "-p", "staging")).stdout).toContain("Run `mariadb-rw-axi import <file.sql> -d shop_test -p staging` to load a dump");
  });

  it("an import that switches databases names both reruns", async () => {
    const dump = join(process.env["MARIADB_RW_AXI_CONFIG_DIR"]!, "blog.sql");
    writeFileSync(dump, "CREATE DATABASE IF NOT EXISTS blog;\nUSE blog;\nCREATE TABLE posts (id INT);\n");
    const { stdout, exitCode } = await rw("import", dump, "-p", "staging", "-d", "blog_copy", "--confirm");
    expect(exitCode).toBe(2);
    expect(stdout).toContain(`Run \`mariadb-rw-axi import ${dump} -p staging -d blog_copy --confirm --skip-use\` to load everything into 'blog_copy'`);
    expect(stdout).toContain(`Run \`mariadb-rw-axi import ${dump} -p staging -d blog_copy --confirm --follow-use\` to write to blog as the script says`);
  });

  it("login hints use the new profile", async () => {
    fake.responder = answer({ "SELECT VERSION()": { columns: ["version", "user"], rows: [["10.11.20-MariaDB-ubu2204", "root@%"]] }, "SELECT 1 FROM": { columns: ["1"], rows: [] } });
    const { stdout } = await rw("auth", "login", "--profile", "dev", "--user", "root", "--no-password", "-d", "shop_test");
    expect(help(stdout)).toBe(
      "help[3]:\n  - Database 'shop_test' does not exist yet - create it with `mariadb-rw-axi db create shop_test -p dev`\n  - Run `mariadb-rw-axi doctor -p dev` to check the account's grants\n  - Run `mariadb-rw-axi` for an overview\n",
    );
  });
});

const json = async (run: typeof ro, ...argv: string[]) => {
  const { stdout, exitCode } = await run(...argv, "--json");
  return { value: JSON.parse(stdout) as Record<string, any>, exitCode };
};

describe("server errors name the next step", () => {
  beforeEach(() => {
    const config = { profiles: { staging: { host: "127.0.0.1", port: 3306, user: "agent", password: false } } };
    for (const prefix of ["MARIADB_AXI", "MARIADB_RW_AXI"]) writeFileSync(join(process.env[`${prefix}_CONFIG_DIR`]!, "config.json"), JSON.stringify(config));
  });
  const help = (stdout: string) => stdout.slice(stdout.indexOf("help["));
  const failWith = (prefix: string, errno: number, sqlMessage: string) => (fake.responder = answer({ [prefix]: { error: { errno, sqlMessage } } }));

  it("1146 lists the tables and searches names on the same connection", async () => {
    failWith("SELECT", 1146, "Table 'shop.nope' doesn't exist");
    const { stdout, exitCode } = await ro("query", "SELECT * FROM nope", "-p", "staging", "-d", "shop");
    expect(exitCode).toBe(1);
    expect(stdout).toContain("code: NOT_FOUND");
    expect(help(stdout)).toBe(
      "help[2]:\n  - Run `mariadb-axi tables -d shop -p staging` to list its tables\n  - Run `mariadb-axi find <name> -p staging` to search table and column names\n",
    );
  });

  it("1146 names the missing table's database, not the -d of the command", async () => {
    failWith("SELECT", 1146, "Table 'other.nope' doesn't exist");
    expect(help((await ro("sample", "other.nope", "-p", "staging", "-d", "shop")).stdout)).toBe(
      "help[2]:\n  - Run `mariadb-axi tables -d other -p staging` to list its tables\n  - Run `mariadb-axi find <name> -p staging` to search table and column names\n",
    );
    // No -d and no database on the profile: the message still names it.
    expect(help((await ro("query", "SELECT * FROM other.nope", "-p", "staging")).stdout)).toContain("Run `mariadb-axi tables -d other -p staging` to list its tables");
  });

  it("1146 without a database in the message falls back to -d or a placeholder", async () => {
    failWith("SELECT", 1146, "Table 'nope' doesn't exist");
    expect(help((await ro("query", "SELECT * FROM nope", "-p", "staging", "-d", "shop")).stdout)).toContain("Run `mariadb-axi tables -p staging -d shop` to list its tables");
    expect(help((await ro("query", "SELECT * FROM nope", "-p", "staging")).stdout)).toContain("Run `mariadb-axi tables -d <database> -p staging` to list its tables");
  });

  it("1049 while connecting lists the databases without -d", async () => {
    fake.connectError = { errno: 1049, sqlMessage: "Unknown database 'nope'" };
    const { stdout } = await ro("tables", "-p", "staging", "-d", "nope");
    expect(stdout).toContain("code: NOT_FOUND");
    expect(help(stdout)).toBe("help[1]:\n  - Run `mariadb-axi databases -p staging` to list the databases\n");
  });

  it("1049 from the profile's database lists the databases, and databases connects without one", async () => {
    const config = { profiles: { gone: { host: "127.0.0.1", port: 3306, user: "agent", password: false, database: "gone" } } };
    writeFileSync(join(process.env["MARIADB_AXI_CONFIG_DIR"]!, "config.json"), JSON.stringify(config));
    fake.connectError = { errno: 1049, sqlMessage: "Unknown database 'gone'" };
    expect(help((await ro("tables", "-p", "gone")).stdout)).toBe("help[1]:\n  - Run `mariadb-axi databases -p gone` to list the databases\n");
    resetFake();
    fake.responder = answer({ "SELECT s.SCHEMA_NAME": { columns: ["name", "tables", "bytes"], rows: [["shop", 2, 0]] } });
    const { stdout, exitCode } = await ro("databases", "-p", "gone");
    expect(exitCode, stdout).toBe(0);
    expect(fake.connections[0]!.options["database"]).toBeUndefined();
    expect(stdout).toContain("default: gone");
  });

  it("1049 in exec offers db create before the databases", async () => {
    fake.connectError = { errno: 1049, sqlMessage: "Unknown database 'shop_new'" };
    expect(help((await rw("exec", "UPDATE t SET a = 1 WHERE id = 1", "-p", "staging", "-d", "shop_new")).stdout)).toBe(
      "help[2]:\n  - Run `mariadb-rw-axi db create shop_new -p staging` to create it\n  - Run `mariadb-rw-axi databases -p staging` to list the databases\n",
    );
  });

  it("1044 lists the databases without -d", async () => {
    fake.connectError = { errno: 1044, sqlMessage: "Access denied for user 'agent'@'%' to database 'secret'" };
    const { stdout } = await ro("tables", "-p", "staging", "-d", "secret");
    expect(stdout).toContain("code: FORBIDDEN");
    expect(help(stdout)).toBe("help[1]:\n  - Run `mariadb-axi databases -p staging` to list the databases\n");
  });

  it("doctor names the databases for 1049 and 1044 at connect", async () => {
    fake.connectError = { errno: 1049, sqlMessage: "Unknown database 'nope'" };
    expect(help((await ro("doctor", "-p", "staging", "-d", "nope")).stdout)).toBe("help[1]:\n  - Run `mariadb-axi databases -p staging` to list the databases\n");
    fake.connectError = { errno: 1044, sqlMessage: "Access denied for user 'agent'@'%' to database 'secret'" };
    expect(help((await ro("doctor", "-p", "staging", "-d", "secret")).stdout)).toBe("help[1]:\n  - Run `mariadb-axi databases -p staging` to list the databases\n");
  });

  it("db create and drop point at doctor for 1044", async () => {
    const doctor = "help[1]:\n  - Run `mariadb-rw-axi doctor -p staging` to see what this account may do\n";
    const denied = { error: { errno: 1044, sqlMessage: "Access denied for user 'agent'@'%' to database 'x'" } };
    fake.responder = answer({ "SELECT 1 FROM information_schema.SCHEMATA": { columns: ["1"], rows: [] }, "CREATE DATABASE": denied });
    expect(help((await rw("db", "create", "x", "-p", "staging")).stdout)).toBe(doctor);
    fake.responder = answer({ "SELECT COUNT": { columns: ["tables", "bytes"], rows: [[2, 0]] }, "DROP DATABASE": denied });
    expect(help((await rw("db", "drop", "x", "--confirm", "-p", "staging")).stdout)).toBe(doctor);
    expect(sqls()).toContain("DROP DATABASE `x`");
  });

  it("1046 reruns with a database and lists the databases", async () => {
    failWith("SELECT", 1046, "No database selected");
    expect(help((await ro("query", "SELECT * FROM t", "-p", "staging")).stdout)).toBe(
      "help[2]:\n  - Run `mariadb-axi query 'SELECT * FROM t' -p staging --database <database>` to pick a database\n  - Run `mariadb-axi databases -p staging` to list the databases\n",
    );
    failWith("UPDATE", 1046, "No database selected");
    expect(help((await rw("exec", "UPDATE t SET a = 1 WHERE id = 1", "-p", "staging")).stdout)).toBe(
      "help[2]:\n  - Run `mariadb-rw-axi exec 'UPDATE t SET a = 1 WHERE id = 1' -p staging --database <database>` to pick a database\n  - Run `mariadb-rw-axi databases -p staging` to list the databases\n",
    );
  });

  it("1046 with a password in the arguments names the change only", async () => {
    failWith("ALTER", 1046, "No database selected");
    expect(help((await rw("exec", "ALTER USER app IDENTIFIED BY 'pw'", "-p", "staging")).stdout)).toBe(
      "help[2]:\n  - Rerun the same command with --database <database> to pick a database\n  - Run `mariadb-rw-axi databases -p staging` to list the databases\n",
    );
  });

  it("1046 on SQL from stdin says to pipe it in again", async () => {
    failWith("SELECT", 1046, "No database selected");
    const { stdout } = await withStdin("SELECT * FROM t", () => ro("query", "-", "-p", "staging"));
    expect(help(stdout)).toContain("Pipe the same input into `mariadb-axi query - -p staging --database <database>` to pick a database");
  });

  it("a user argument that reads like a placeholder stays quoted", async () => {
    failWith("<database>", 1046, "No database selected");
    expect(help((await rw("exec", "<database>", "-p", "staging")).stdout)).toContain("Run `mariadb-rw-axi exec '<database>' -p staging --database <database>` to pick a database");
  });

  it("1046 in an import offers the rerun only while nothing was applied", async () => {
    const file = join(process.env["MARIADB_RW_AXI_CONFIG_DIR"]!, "nodb.sql");
    writeFileSync(file, "INSERT INTO t VALUES (1);\nINSERT INTO u VALUES (1);\n");
    const databases = "  - Run `mariadb-rw-axi databases -p staging` to list the databases\n";
    fake.responder = answer({ "INSERT INTO t": { error: { errno: 1046, sqlMessage: "No database selected" } } });
    expect(help((await rw("import", file, "-p", "staging", "--confirm")).stdout)).toBe(
      'help[4]:\n  - "failed statement: INSERT INTO t VALUES (1)"\n' +
        `  - Run \`mariadb-rw-axi import ${file} -p staging --confirm --database <database>\` to pick a database\n${databases}  - 0 earlier statements were applied (autocommit)\n`,
    );
    fake.responder = answer({ "INSERT INTO t": { ok: { affectedRows: 1 } }, "INSERT INTO u": { error: { errno: 1046, sqlMessage: "No database selected" } } });
    expect(help((await rw("import", file, "-p", "staging", "--confirm")).stdout)).toBe(
      `help[3]:\n  - "failed statement: INSERT INTO u VALUES (1)"\n${databases}  - 1 earlier statements were applied (autocommit)\n`,
    );
  });

  it("the --skip-use hint for a script from stdin says to pipe it in again", async () => {
    const { stdout } = await withStdin("CREATE DATABASE blog;\nUSE blog;\nCREATE TABLE t (a INT);\n", () => rw("import", "-", "-p", "staging", "-d", "blog_copy"));
    expect(stdout).toContain("Pipe the same input into `mariadb-rw-axi import - -p staging -d blog_copy --skip-use` to load everything into 'blog_copy'");
  });

  it("1143 points at doctor", async () => {
    failWith("SELECT", 1143, "SELECT command denied to user 'agent'@'localhost' for column 'pw' in table 'customers'");
    expect(help((await ro("query", "SELECT pw FROM customers", "-p", "staging", "-d", "shop")).stdout)).toBe(
      "help[1]:\n  - Run `mariadb-axi doctor -p staging` to see what this account may do\n",
    );
  });

  it("1054 points at describe", async () => {
    failWith("SELECT", 1054, "Unknown column 'nope' in 'field list'");
    expect(help((await ro("query", "SELECT nope FROM orders", "-p", "staging", "-d", "shop")).stdout)).toBe(
      "help[1]:\n  - Run `mariadb-axi describe <table> -p staging -d shop` for its columns\n",
    );
  });

  it("1064 names the quoting of read sessions, and plain MariaDB syntax for exec", async () => {
    failWith("SELECT", 1064, "You have an error in your SQL syntax near 'FORM orders'");
    expect(help((await ro("query", "SELECT * FORM orders", "-p", "staging", "-d", "shop")).stdout)).toBe(
      "help[1]:\n  - Check the statement - read sessions use default MariaDB quoting with backticks for identifiers and single quotes for strings\n",
    );
    failWith("UPDATE", 1064, "You have an error in your SQL syntax near 'SETT a = 1'");
    expect(help((await rw("exec", "UPDATE orders SETT a = 1 WHERE id = 1", "-p", "staging", "-d", "shop")).stdout)).toBe(
      "help[1]:\n  - Check the statement against MariaDB syntax\n",
    );
  });

  it("1142 points at doctor without -d", async () => {
    failWith("SELECT", 1142, "SELECT command denied to user 'agent'@'localhost' for table 'secrets'");
    const { stdout } = await ro("query", "SELECT * FROM secrets", "-p", "staging", "-d", "shop");
    expect(stdout).toContain("code: FORBIDDEN");
    expect(help(stdout)).toBe("help[1]:\n  - Run `mariadb-axi doctor -p staging` to see what this account may do\n");
  });

  it("1792 explains the read-only session and names exec only in mariadb-rw-axi", async () => {
    failWith("SELECT", 1792, "Cannot execute statement in a READ ONLY transaction");
    expect(help((await ro("query", "SELECT bump()", "-p", "staging", "-d", "shop")).stdout)).toBe(
      "help[1]:\n  - The statement writes data, so the read-only session refused it\n",
    );
    expect(help((await rw("query", "SELECT bump()", "-p", "staging", "-d", "shop")).stdout)).toBe(
      'help[2]:\n  - The statement writes data, so the read-only session refused it\n  - Writes go through `mariadb-rw-axi exec "<sql>" -p staging -d shop`\n',
    );
  });

  it("leaves other server errors unchanged", async () => {
    failWith("SELECT", 1366, "Incorrect integer value");
    const { stdout, exitCode } = await ro("query", "SELECT 1", "-p", "staging", "-d", "shop");
    expect(exitCode).toBe(1);
    expect(stdout).toContain("code: SQL_ERROR");
    expect(stdout).not.toContain("help[");
  });

  it("1049 while an import connects offers db create and lists the databases without -d", async () => {
    const file = join(process.env["MARIADB_RW_AXI_CONFIG_DIR"]!, "ok.sql");
    writeFileSync(file, "INSERT INTO t VALUES (1);\n");
    fake.connectError = { errno: 1049, sqlMessage: "Unknown database 'nope'" };
    const { stdout } = await rw("import", file, "-p", "staging", "-d", "nope", "--confirm");
    expect(stdout).toContain("code: NOT_FOUND");
    expect(help(stdout)).toBe(
      "help[2]:\n  - Run `mariadb-rw-axi db create nope -p staging` to create it\n  - Run `mariadb-rw-axi databases -p staging` to list the databases\n",
    );
  });

  it("adds the hints after the failed statement of an import", async () => {
    const file = join(process.env["MARIADB_RW_AXI_CONFIG_DIR"]!, "bad.sql");
    writeFileSync(file, "INSERT INTO nope VALUES (1);\n");
    failWith("INSERT", 1146, "Table 'shop.nope' doesn't exist");
    expect(help((await rw("import", file, "-p", "staging", "-d", "shop", "--confirm")).stdout)).toBe(
      'help[4]:\n  - "failed statement: INSERT INTO nope VALUES (1)"\n' +
        "  - Run `mariadb-rw-axi tables -d shop -p staging` to list its tables\n  - Run `mariadb-rw-axi find <name> -p staging` to search table and column names\n  - 0 earlier statements were applied (autocommit)\n",
    );
  });
});

describe("schema commands", () => {
  it("requires a database before connecting", async () => {
    process.env["MARIADB_AXI_URL"] = "mariadb://agent@127.0.0.1:3306";
    const { stdout, exitCode } = await ro("tables");
    expect(exitCode).toBe(2);
    expect(stdout).toContain("no database selected");
    expect(fake.connections).toHaveLength(0);
  });

  it("lists tables by size with honest totals", async () => {
    fake.responder = answer({
      "SET ": { ok: {} },
      "SELECT TABLE_NAME AS name, TABLE_TYPE": {
        columns: ["name", "type", "rows_est", "data", "idx"],
        rows: [
          ["orders", "BASE TABLE", 1200, 2_000_000, 500_000],
          ["customers", "BASE TABLE", 50, 16384, 0],
          ["order_view", "VIEW", null, null, null],
          ["order_seq", "SEQUENCE", 1, 0, 0],
        ],
      },
    });
    const { stdout } = await ro("tables", "--sort", "size", "--limit", "1");
    expect(stdout).toContain("total: 3 tables; 1 views; 2.4 MB");
    expect(stdout).toContain("tables[1]{name,kind,rows_est,size}:\n  orders,table,1200,2.4 MB");
    expect(stdout).toContain("Showing 1 of 4");
    expect(sqls()[0]).toBe("SET SESSION tx_read_only = ON, SESSION max_statement_time = ?");
    const byName = await ro("tables");
    expect(byName.stdout).toContain("  order_seq,sequence,1,0 B\n  order_view,view,null,null\n");
  });

  it("describes columns, indexes and both directions of foreign keys", async () => {
    fake.responder = answer({
      "SELECT TABLE_TYPE": { columns: ["type", "engine", "rows_est", "bytes", "comment"], rows: [["BASE TABLE", "InnoDB", 10, 16384, ""]] },
      "SELECT COLUMN_NAME": {
        columns: ["name", "type", "nullable", "k", "def", "extra", "comment"],
        rows: [["id", "int", "NO", "PRI", null, "auto_increment", ""], ["customer_id", "int", "NO", "MUL", null, "", ""]],
      },
      "SELECT INDEX_NAME": { columns: ["name", "cols", "non_unique"], rows: [["PRIMARY", "id", 0], ["fk_customer", "customer_id", 1]] },
      "SELECT k.CONSTRAINT_NAME": {
        columns: ["name", "cols", "ref_db", "ref_table", "ref_cols", "on_delete", "on_update"],
        rows: [["fk_customer", "customer_id", "shop", "customers", "id", "CASCADE", "NO ACTION"]],
      },
      "SELECT c.CONSTRAINT_NAME": { columns: ["name", "clause"], rows: [["chk_total", "(`total` >= 0)"]] },
      "SELECT TRIGGER_NAME": { columns: ["name", "timing", "event"], rows: [] },
      "SELECT TABLE_SCHEMA": { columns: ["db", "tbl", "cols"], rows: [["shop", "order_items", "order_id"]] },
    });
    const { stdout } = await ro("describe", "orders");
    expect(stdout).toContain("columns[2]{name,type,nullable,key,default,extra}:\n  id,int,false,PRI,null,auto_increment");
    expect(stdout).toContain("indexes[2]{name,columns,unique}:\n  PRIMARY,id,true");
    expect(stdout).toContain("foreign_keys[1]{name,columns,references,on_delete,on_update}:\n  fk_customer,customer_id,customers(id),CASCADE,NO ACTION");
    expect(stdout).toContain("checks[1]{name,clause}:");
    expect(stdout).not.toContain("triggers");
    expect(stdout).toContain("referenced_by[1]{table,columns}:\n  order_items,order_id");
  });

  it("suggests close table names on a miss", async () => {
    fake.responder = answer({
      "SELECT TABLE_TYPE": { columns: ["type"], rows: [] },
      "SELECT TABLE_NAME AS name FROM": { columns: ["name"], rows: [["orders"], ["order_items"], ["customers"]] },
    });
    const { stdout, exitCode } = await ro("describe", "order");
    expect(exitCode).toBe(1);
    expect(stdout).toContain("code: NOT_FOUND");
    expect(stdout).toContain("did you mean: orders, order_items");
  });

  const TRADITIONAL = ["id", "select_type", "table", "type", "possible_keys", "key", "key_len", "ref", "rows", "Extra"];

  it("explains without running as a compact table by default and refuses non-SELECT", async () => {
    fake.responder = answer({ "EXPLAIN SELECT": { columns: TRADITIONAL, rows: [[1, "SIMPLE", "orders", "const", "PRIMARY", "PRIMARY", "4", "const", "1", ""]] } });
    const { stdout } = await ro("explain", "SELECT * FROM orders WHERE id = 1");
    expect(sqls()).toContain("EXPLAIN SELECT * FROM orders WHERE id = 1");
    expect(stdout).toContain("result[1]{id,select_type,table,type,possible_keys,key,key_len,ref,rows,Extra}:\n  1,SIMPLE,orders,const,PRIMARY,PRIMARY,4,const,1,\"\"");
    const shown = await ro("explain", "SHOW TABLES");
    expect(shown.exitCode).toBe(2);
    expect(shown.stdout).toContain("explain takes a SELECT (or WITH ... SELECT / VALUES) query");
  });

  it("explains as JSON with --format json", async () => {
    const plan = '{\n  "query_block": {\n    "select_id": 1\n  }\n}';
    fake.responder = answer({ "EXPLAIN FORMAT=JSON SELECT": { columns: ["EXPLAIN"], rows: [[plan]] } });
    const { stdout } = await ro("explain", "--format", "json", "SELECT * FROM orders WHERE id = 1");
    expect(sqls()).toContain("EXPLAIN FORMAT=JSON SELECT * FROM orders WHERE id = 1");
    expect(stdout).toBe(`plan:\n---\n${plan}\n---\n`);
  });

  it("--analyze runs ANALYZE in the read-only session in both formats", async () => {
    fake.responder = answer({
      "ANALYZE FORMAT=JSON SELECT": { columns: ["ANALYZE"], rows: [['{\n  "query_block": {\n    "r_total_time_ms": 0.1\n  }\n}']] },
      "ANALYZE SELECT": { columns: [...TRADITIONAL.slice(0, 9), "r_rows", "filtered", "r_filtered", "Extra"], rows: [[1, "SIMPLE", "orders", "ALL", null, null, null, null, "3", "3.00", "100.00", "33.33", "Using where"]] },
    });
    const { stdout } = await ro("explain", "--analyze", "SELECT COUNT(*) FROM orders WHERE status = 'paid'");
    expect(sqls().slice(0, 3)).toEqual(["SET SESSION tx_read_only = ON, SESSION max_statement_time = ?", "START TRANSACTION READ ONLY", "ANALYZE SELECT COUNT(*) FROM orders WHERE status = 'paid'"]);
    expect(stdout).toContain("1,SIMPLE,orders,ALL,null,null,null,null,3,3,100,33.33,Using where");
    const json = await ro("explain", "--analyze", "--format", "json", "SELECT COUNT(*) FROM orders");
    expect(sqls()).toContain("ANALYZE FORMAT=JSON SELECT COUNT(*) FROM orders");
    expect(json.stdout).toContain('plan:\n---\n{\n  "query_block": {\n    "r_total_time_ms": 0.1');
  });

  it("explain maps a run past --timeout to TIMEOUT", async () => {
    fake.responder = answer({ ANALYZE: { error: { errno: 1969, sqlMessage: "Query execution was interrupted (max_statement_time exceeded)" } } });
    const { stdout, exitCode } = await ro("explain", "--analyze", "--timeout", "1", "SELECT COUNT(*) FROM orders");
    expect(exitCode).toBe(1);
    expect(stdout).toContain("code: TIMEOUT");
    expect(fake.calls[0]!.values).toEqual([1]);
  });

  it("shows MariaDB column defaults as values and sequences by kind", async () => {
    fake.responder = answer({
      "SELECT TABLE_TYPE": { columns: ["type", "engine", "rows_est", "bytes", "comment", "collation"], rows: [["SEQUENCE", "InnoDB", 1, 16384, "", null]] },
      "SELECT COLUMN_NAME": {
        columns: ["name", "type", "nullable", "k", "def", "extra", "comment"],
        rows: [
          ["status", "varchar(20)", "NO", "", "'paid'", "", ""],
          ["note", "varchar(20)", "YES", "", "NULL", "", ""],
          ["word", "varchar(20)", "YES", "", "'NULL'", "", ""],
          ["quote", "varchar(20)", "YES", "", "'it''s'", "", ""],
          ["created_at", "timestamp", "NO", "", "current_timestamp()", "", ""],
          ["qty", "int(11)", "NO", "", "0", "", ""],
        ],
      },
      "SELECT INDEX_NAME": { columns: ["name", "cols", "non_unique"], rows: [] },
      "SELECT k.CONSTRAINT_NAME": { columns: ["name"], rows: [] },
      "SELECT c.CONSTRAINT_NAME": { columns: ["name"], rows: [] },
      "SELECT TRIGGER_NAME": { columns: ["name"], rows: [] },
      "SELECT TABLE_SCHEMA": { columns: ["db"], rows: [] },
    });
    const { value } = await json(ro, "describe", "order_seq");
    expect(value["table"]).toEqual({ name: "shop.order_seq", kind: "sequence", rows_est: 1, size: "16 KB" });
    expect(value["columns"].map((c: Record<string, unknown>) => c["default"])).toEqual(["paid", null, "NULL", "it's", "current_timestamp()", "0"]);
    expect(sqls().find((sql) => sql.startsWith("SELECT INDEX_NAME"))).not.toContain("EXPRESSION");
  });
});

describe("help", () => {
  const ROOT = ["find", "databases", "tables", "describe", "sample", "query", "explain", "doctor", "auth", "setup", "context", "home"];

  it.each([
    ...ROOT.map((command) => ["mariadb-axi", command] as const),
    ...[...ROOT, "exec", "import", "db"].map((command) => ["mariadb-rw-axi", command] as const),
  ])("%s %s --help shows usage and at least two examples", async (cli, command) => {
    const { stdout, exitCode } = await (cli === "mariadb-axi" ? ro : rw)(command, "--help");
    expect(exitCode).toBe(0);
    expect(stdout).toMatch(/^usage: /);
    const examples = stdout.split("\nexamples:\n")[1]?.split("\n").filter((line) => line.startsWith(`  ${cli} `)) ?? [];
    expect(examples.length).toBeGreaterThanOrEqual(2);
  });

  it("doctor --help has examples with connection flags", async () => {
    const { stdout } = await ro("doctor", "--help");
    expect(stdout).toContain("examples:\n  mariadb-axi doctor\n  mariadb-axi doctor -p dev\n");
    expect(fake.connections).toHaveLength(0);
  });
});

describe("refusals", () => {
  it.each([["update"], ["update", "--check"], ["update", "--help"], ["update", "-h"], ["-p", "dev", "update"]])(
    "shadows the SDK's self-upgrading update in both tools: %s",
    async (...args) => {
      const read = await ro(...args);
      expect(read.exitCode).toBe(2);
      expect(read.stdout).toBe(
        [
          "error: mariadb-axi is read-only and has no update command",
          "code: READ_ONLY",
          "help[2]:",
          "  - For data on a local dev database use `mariadb-rw-axi exec 'UPDATE ...'`",
          "  - Upgrading is `npm install -g mariadb-axi@latest`, run by a human",
          "",
        ].join("\n"),
      );
      const write = await rw(...args);
      expect(write.exitCode).toBe(2);
      expect(write.stdout).toContain("error: mariadb-rw-axi has no update command\ncode: VALIDATION_ERROR");
      expect(write.stdout).toContain("Upgrading is `npm install -g mariadb-rw-axi@latest`, run by a human");
      expect(fake.connections).toHaveLength(0);
    },
  );

  it("leaves the SDK's built-in update out of --help", async () => {
    for (const run of [ro, rw]) {
      const { stdout } = await run("--help");
      expect(stdout).not.toContain("built-in");
      expect(stdout).not.toContain("update --check");
    }
  });

  it.each([
    [["exec", "UPDATE orders SET status = 'paid' WHERE id = 1"], 'exec "<sql>"'],
    [["exec", "--help"], 'exec "<sql>"'],
    [["-d", "shop", "exec", "--file", "fix.sql"], 'exec "<sql>"'],
    [["import", "dump.sql", "--confirm"], "import <file.sql>"],
    [["db", "drop", "shop", "--confirm"], "db <create|drop> <name>"],
  ])("answers mariadb-rw-axi's commands in mariadb-axi with READ_ONLY: %j", async (args, usage) => {
    const { stdout, exitCode } = await ro(...args);
    expect(exitCode).toBe(2);
    expect(stdout).toContain(`is a mariadb-rw-axi command - mariadb-axi is read-only\ncode: READ_ONLY`);
    expect(stdout).toContain(`For a local dev database use \`mariadb-rw-axi ${usage}\``);
    expect(fake.connections).toHaveLength(0);
  });

  it("keeps refusals out of the command list", async () => {
    const { stdout } = await ro("nope");
    expect(stdout).toContain("commands: find, databases, tables, describe, sample, query, explain, doctor, auth, setup, context (no command = live overview)");
  });
});

describe("doctor", () => {
  const DOCTOR_COLUMNS = ["version", "user", "db", "ro", "server_ro", "role"];

  it("checks tx_read_only and the active role", async () => {
    fake.responder = answer({
      "SELECT VERSION()": { columns: DOCTOR_COLUMNS, rows: [["10.11.20-MariaDB-ubu2204", "agent@%", "shop", 1, 0, null]] },
      "SHOW GRANTS": { columns: ["g"], rows: [["GRANT SELECT ON `shop`.* TO `agent`@`%`"]] },
    });
    await ro("doctor");
    expect(sqls()).toContain("SELECT VERSION() AS version, CURRENT_USER() AS user, DATABASE() AS db, @@tx_read_only AS ro, @@global.read_only AS server_ro, CURRENT_ROLE() AS role");
  });

  it("warns when read-only credentials can write", async () => {
    fake.responder = answer({
      "SELECT VERSION()": { columns: DOCTOR_COLUMNS, rows: [["10.11.20-MariaDB", "agent@%", "shop", 1, 0, null]] },
      "SHOW GRANTS": { columns: ["Grants for agent@%"], rows: [["GRANT SELECT, INSERT, UPDATE ON `shop`.* TO `agent`@`%`"]] },
    });
    const { stdout } = await ro("doctor");
    expect(stdout).toMatch(/^warning: these credentials can write/);
    expect(stdout).toContain("read_only_session: verified");
    expect(stdout).toContain("grants: write-capable - INSERT; UPDATE");
    expect(stdout).toContain("GRANT SELECT, SHOW VIEW ON <database>.*");
  });

  it("stays quiet for a SELECT-only account", async () => {
    fake.responder = answer({
      "SELECT VERSION()": { columns: DOCTOR_COLUMNS, rows: [["10.11.20-MariaDB", "agent@%", "shop", 1, 0, null]] },
      "SHOW GRANTS": { columns: ["g"], rows: [["GRANT USAGE ON *.* TO `agent`@`%`"], ["GRANT SELECT ON `shop`.* TO `agent`@`%`"]] },
    });
    const { stdout } = await ro("doctor");
    expect(stdout).not.toContain("warning");
    expect(stdout).toContain("grants: read-only - USAGE; SELECT");
  });

  const ROLE_GRANTS = [
    ["GRANT `r_read` TO `ro`@`%`"],
    ["GRANT PROCESS, BINLOG MONITOR, SLAVE MONITOR ON *.* TO `ro`@`%` IDENTIFIED BY PASSWORD '*D82A1F0E3C4B5A6978D0E1F2A3B4C5D6E7F80912'"],
    ["GRANT USAGE ON *.* TO `r_read`"],
    ["GRANT SELECT, SHOW VIEW ON `shop`.* TO `r_read`"],
    ["SET DEFAULT ROLE `r_read` FOR `ro`@`%`"],
  ];

  it("counts the active role's privileges and stays quiet when no other role is granted", async () => {
    fake.responder = answer({
      "SELECT VERSION()": { columns: DOCTOR_COLUMNS, rows: [["10.11.20-MariaDB", "ro@%", "shop", 1, 0, "r_read"]] },
      "SHOW GRANTS": { columns: ["g"], rows: ROLE_GRANTS },
    });
    const { stdout } = await ro("doctor");
    expect(stdout).not.toContain("warning");
    expect(stdout).toContain("grants: read-only - PROCESS; BINLOG MONITOR; SLAVE MONITOR; USAGE; SELECT; SHOW VIEW");
    expect(stdout).toContain("r_read (active role r_read; only its privileges are counted)");
    expect(stdout).not.toContain("D82A1F0E");
  });

  it("warns about granted roles that are not active", async () => {
    fake.responder = answer({
      "SELECT VERSION()": { columns: DOCTOR_COLUMNS, rows: [["10.11.20-MariaDB", "ro@%", "shop", 1, 0, null]] },
      "SHOW GRANTS": { columns: ["g"], rows: [["GRANT `r_write` TO `ro`@`%`"], ["GRANT SELECT ON `shop`.* TO `ro`@`%`"]] },
    });
    const { stdout } = await ro("doctor");
    expect(stdout).toMatch(/^warning: these credentials may write through roles/);
    expect(stdout).toContain("r_write (no active role; their privileges are not counted)");
  });
});

describe("auth", () => {
  it("validates before saving a profile and keeps the password out of the config", async () => {
    delete process.env["MARIADB_AXI_URL"];
    fake.responder = answer({
      "SELECT VERSION()": { columns: ["version", "user"], rows: [["10.11.20-MariaDB", "root@%"]] },
      "SELECT 1 FROM information_schema.SCHEMATA": { columns: ["1"], rows: [[1]] },
    });
    const login = await ro("auth", "login", "--profile", "local", "--user", "root", "--no-password", "-d", "shop");
    expect(login.exitCode).toBe(0);
    expect(fake.connections[0]!.options["database"]).toBeUndefined();
    const context = await ro("context");
    expect(context.stdout).toContain("profiles[1]{name,target,active}:\n  local,\"root@127.0.0.1:3306/shop\",true");
  });

  it("does not save a profile the server rejects", async () => {
    delete process.env["MARIADB_AXI_URL"];
    fake.connectError = { errno: 1045, sqlMessage: "Access denied for user 'root'" };
    const { stdout, exitCode } = await ro("auth", "login", "--profile", "local", "--user", "root", "--no-password");
    expect(exitCode).toBe(1);
    expect(stdout).toContain("code: AUTH_REQUIRED");
    expect((await ro("context")).stdout).toContain("status: not configured");
  });
});

describe("mariadb-rw-axi", () => {
  it("refuses non-loopback hosts before connecting", async () => {
    process.env["MARIADB_RW_AXI_URL"] = "mariadb://root@203.0.113.7:3306/shop";
    const { stdout, exitCode } = await rw("query", "SELECT 1");
    expect(exitCode).toBe(1);
    expect(stdout).toContain("code: FORBIDDEN");
    expect(fake.connections).toHaveLength(0);
  });

  it("keeps query read-only and points writes at exec", async () => {
    const { stdout, exitCode } = await rw("query", "UPDATE orders SET status = 'x' WHERE id = 1");
    expect(exitCode).toBe(2);
    expect(stdout).toContain('Writes go through `mariadb-rw-axi exec "<sql>"`');
  });

  it("runs exec without the read-only session", async () => {
    fake.responder = answer({ UPDATE: { ok: { affectedRows: 2, info: "Rows matched: 2  Changed: 2  Warnings: 0" } } });
    const { stdout, exitCode } = await rw("exec", "UPDATE orders SET status = 'paid' WHERE id IN (1, 2)");
    expect(exitCode).toBe(0);
    expect(sqls()).toEqual(["UPDATE orders SET status = 'paid' WHERE id IN (1, 2)"]);
    expect(stdout).toContain("affected_rows: 2");
  });

  it("previews irreversible statements until --confirm", async () => {
    const preview = await rw("exec", "DELETE FROM orders");
    expect(preview.exitCode).toBe(0);
    expect(preview.stdout).toContain("risk: irreversible - DELETE without WHERE affects every row");
    expect(fake.connections).toHaveLength(0);
    fake.responder = answer({ DELETE: { ok: { affectedRows: 7 } } });
    const run = await rw("exec", "DELETE FROM orders", "--confirm");
    expect(run.stdout).toContain("affected_rows: 7");
  });

  it("shows server warnings after exec", async () => {
    fake.responder = answer({ INSERT: { ok: { affectedRows: 1, warningStatus: 1 } }, "SHOW WARNINGS": { columns: ["Level", "Code", "Message"], rows: [["Warning", 1265, "Data truncated"]] } });
    const { stdout } = await rw("exec", "INSERT INTO t VALUES ('long')");
    expect(stdout).toContain("warnings[1]{level,code,message}:\n  Warning,1265,Data truncated");
  });

  it("creates databases idempotently without the default database", async () => {
    let exists = false;
    fake.responder = (sql) => {
      if (sql.startsWith("SELECT 1 FROM information_schema.SCHEMATA")) return { columns: ["1"], rows: exists ? [[1]] : [] };
      if (sql.startsWith("CREATE DATABASE")) {
        exists = true;
        return { ok: {} };
      }
      return undefined;
    };
    expect((await rw("db", "create", "shop_test")).stdout).toContain("result: created");
    expect(sqls()).toContain("CREATE DATABASE `shop_test`");
    expect(fake.connections[0]!.options["database"]).toBeUndefined();
    expect((await rw("db", "create", "shop_test")).stdout).toContain("already exists (no-op)");
  });

  it("previews db drop with what it would delete", async () => {
    fake.responder = answer({ "SELECT COUNT": { columns: ["tables", "bytes"], rows: [[3, 49152]] } });
    const { stdout } = await rw("db", "drop", "shop_test");
    expect(stdout).toContain("risk: irreversible - deletes 3 tables (48 KB)");
    expect(sqls().some((s) => s.startsWith("DROP"))).toBe(false);
    expect((await rw("db", "drop", "mysql")).exitCode).toBe(2);
  });

  it("imports a script statement by statement after --confirm", async () => {
    const file = join(process.env["MARIADB_RW_AXI_CONFIG_DIR"]!, "dump.sql");
    writeFileSync(file, "-- Table structure\nDROP TABLE IF EXISTS t;\nCREATE TABLE t (a INT);\nINSERT INTO t VALUES (1),(2);\n-- Dump completed\n");
    const preview = await rw("import", file);
    expect(preview.stdout).toContain("irreversible_statements[1]{at,statement}:\n  1,DROP TABLE IF EXISTS t");
    expect(fake.connections).toHaveLength(0);
    fake.responder = answer({ "-- Table": { ok: {} }, CREATE: { ok: {} }, INSERT: { ok: { affectedRows: 2 } } });
    const { stdout } = await rw("import", file, "--confirm");
    expect(stdout).toContain("statements: 3");
    expect(stdout).toContain("affected_rows: 2");
    expect(fake.calls).toHaveLength(3);
  });

  it("previews CREATE OR REPLACE TABLE, SET STATEMENT ... FOR DELETE and a hinted DELETE as irreversible", async () => {
    const file = join(process.env["MARIADB_RW_AXI_CONFIG_DIR"]!, "replace.sql");
    writeFileSync(
      file,
      "CREATE OR REPLACE TABLE t (a INT);\nCREATE OR REPLACE VIEW v AS SELECT 1;\nSET STATEMENT max_statement_time=1 FOR DELETE FROM t;\n/*+ NO_INDEX(t) */ DELETE FROM t;\n",
    );
    const preview = await rw("import", file);
    expect(preview.stdout).toContain(
      "irreversible_statements[3]{at,statement}:\n  1,CREATE OR REPLACE TABLE t (a INT)\n  3,SET STATEMENT max_statement_time=1 FOR DELETE FROM t\n  4,DELETE FROM t",
    );
    expect(fake.connections).toHaveLength(0);
  });

  it("previews statements that are irreversible when a version-gated comment is skipped", async () => {
    const file = join(process.env["MARIADB_RW_AXI_CONFIG_DIR"]!, "gated.sql");
    writeFileSync(file, "\uFEFF/*M!999999\\- enable the sandbox mode */\nDROP TABLE a;\n/*!40101 SET NAMES utf8mb4 */;\n/*!99999 SELECT */ DELETE FROM b;\n");
    const preview = await rw("import", file);
    expect(preview.stdout).toContain("irreversible_statements[2]{at,statement}:");
    expect(preview.stdout).toMatch(/\n {2}1,[^\n]*DROP TABLE a"?\n {2}3,[^\n]*DELETE FROM b\n/);
    expect(fake.connections).toHaveLength(0);
  });

  it("removes the stdin spool after a preview and after a run", async () => {
    const spools = () => new Set(readdirSync(tmpdir()).filter((name) => name.startsWith("mariadb-rw-axi-")));
    const fromStdin = (script: string, ...flags: string[]) =>
      withStdin(script, async () => {
        const before = spools();
        const result = await rw("import", "-", ...flags);
        expect([...spools()].filter((name) => !before.has(name))).toEqual([]);
        return result;
      });
    const preview = (await fromStdin("DROP TABLE t;\n")).stdout;
    expect(preview).toContain("irreversible_statements[1]");
    expect(preview).toContain("Nothing was run. Pipe the same input into `mariadb-rw-axi import - --confirm` to import");
    fake.responder = answer({ INSERT: { ok: { affectedRows: 1 } } });
    expect((await fromStdin("INSERT INTO t VALUES (1);\n", "--confirm")).stdout).toContain("affected_rows: 1");
    fake.responder = answer({ INSERT: { error: { errno: 1146, sqlMessage: "Table 'shop.t' doesn't exist" } } });
    expect((await fromStdin("INSERT INTO t VALUES (1);\n", "--confirm")).exitCode).toBe(1);
  });

  it("reports which import statement failed and what was applied", async () => {
    const file = join(process.env["MARIADB_RW_AXI_CONFIG_DIR"]!, "bad.sql");
    writeFileSync(file, "CREATE TABLE t (a INT);\nINSERT INTO nope VALUES (1);\n");
    fake.responder = answer({ CREATE: { ok: {} }, INSERT: { error: { errno: 1146, sqlMessage: "Table 'shop.nope' doesn't exist" } } });
    const { stdout, exitCode } = await rw("import", file, "--confirm");
    expect(exitCode).toBe(1);
    expect(stdout).toContain("statement 2 of 2 failed");
    expect(stdout).toContain("1 earlier statements were applied");
  });
});

describe("machine-readable output", () => {
  const ORDERS_DESCRIBE: Record<string, Reply> = {
    "SELECT TABLE_TYPE": { columns: ["type", "engine", "rows_est", "bytes", "comment", "collation"], rows: [["BASE TABLE", "InnoDB", 3, 16384, "", "utf8mb4_general_ci"]] },
    "SELECT COLUMN_NAME": { columns: ["name", "type", "nullable", "k", "def", "extra", "comment", "coll", "gen"], rows: [["id", "int", "NO", "PRI", null, "", "", null, ""]] },
    "SELECT INDEX_NAME": { columns: ["name", "cols", "non_unique"], rows: [["PRIMARY", "id", 0]] },
    "SELECT k.CONSTRAINT_NAME": { columns: ["name"], rows: [] },
    "SELECT c.CONSTRAINT_NAME": { columns: ["name"], rows: [] },
    "SELECT TRIGGER_NAME": { columns: ["name"], rows: [] },
    "SELECT TABLE_SCHEMA": { columns: ["db"], rows: [] },
  };

  // ro()/rw() already assert strict TOON for each of these; they have no other test.
  it("commands without their own test still decode as TOON", async () => {
    fake.responder = answer({
      "SELECT * FROM `shop`.`orders`": { columns: ["id", "note"], rows: [[1, "a: b, \"c\""]] },
      "SELECT TABLE_SCHEMA AS db, TABLE_NAME AS name": { columns: ["db", "name", "type", "rows_est"], rows: [["shop", "orders", "BASE TABLE", 3]] },
      "SELECT TABLE_SCHEMA AS db, TABLE_NAME AS tbl": { columns: ["db", "tbl", "name", "type"], rows: [] },
      "EXPLAIN SELECT": { columns: ["id", "select_type", "table", "rows"], rows: [[1, "SIMPLE", "orders", "3"]] },
      "SHOW ENGINE INNODB MUTEX": { columns: ["Type", "Name", "Status"], rows: [["InnoDB", "rwlock: a.cc:1", "waits=1"], ["InnoDB", "rwlock: b.cc:2", "waits=2"]] },
    });
    for (const argv of [["sample", "orders"], ["find", "ord"], ["explain", "SELECT * FROM orders"], ["query", "SHOW ENGINE INNODB MUTEX"]]) {
      expect((await ro(...argv)).exitCode, argv.join(" ")).toBe(0);
    }
    expect((await rw("context")).exitCode).toBe(0);
  });

  it("describes several tables as one list, so no top-level key repeats", async () => {
    fake.responder = (sql, values) => (values[1] === "nope" && sql.startsWith("SELECT TABLE_TYPE") ? { columns: ["type"], rows: [] } : sql.startsWith("SELECT TABLE_NAME AS name FROM") ? { columns: ["name"], rows: [["orders"]] } : answer(ORDERS_DESCRIBE)(sql));
    const { stdout, exitCode } = await ro("describe", "orders", "shop.orders", "nope");
    expect(exitCode).toBe(0);
    expect(stdout).toContain("tables[3]:\n  - name: shop.orders\n    rows_est: 3");
    const { value } = await json(ro, "describe", "orders", "shop.orders", "nope");
    expect(value["tables"].map((t: Record<string, unknown>) => t["name"])).toEqual(["shop.orders", "shop.orders", "shop.nope"]);
    expect(value["tables"][2]).toMatchObject({ status: "not found" });
  });

  it("--json decodes the same object TOON shows", async () => {
    fake.responder = answer({ SELECT: { columns: ["id", "note"], types: [3, 253], rows: [[1, "x: 1"], [2, "42"]] } });
    const toon = await ro("query", "SELECT id, note FROM orders");
    expect((await json(ro, "query", "SELECT id, note FROM orders")).value).toEqual(decode(toon.stdout, { strict: true }));
  });

  it("--json carries fenced raw text as string fields", async () => {
    const ddl = "CREATE TABLE `orders` (\n  `id` int NOT NULL\n) ENGINE=InnoDB";
    const plan = '{\n  "query_block": {\n    "select_id": 1\n  }\n}';
    fake.responder = answer({
      "SHOW CREATE TABLE": { columns: ["Table", "Create Table"], rows: [["orders", ddl]] },
      "EXPLAIN FORMAT=JSON": { columns: ["EXPLAIN"], rows: [[plan]] },
    });
    expect((await json(ro, "query", "SHOW CREATE TABLE orders")).value).toEqual({ Table: "orders", create_table: ddl });
    // Compact JSON stays a string, never decoded as TOON.
    expect(JSON.parse((await json(ro, "query", "EXPLAIN FORMAT=JSON SELECT 1")).value["explain"])).toEqual({ query_block: { select_id: 1 } });
    expect((await json(rw, "explain", "--format", "json", "SELECT * FROM orders WHERE id = 1")).value).toEqual({ plan });
  });

  it("--json keeps errors structured and the exit code", async () => {
    const { value, exitCode } = await json(ro, "query", "DELETE FROM orders");
    expect(exitCode).toBe(2);
    expect(value).toMatchObject({ code: "READ_ONLY" });
    expect(Array.isArray(value["help"] ?? [])).toBe(true);
    expect(fake.connections).toHaveLength(0);
  });

  it("--json works before the command and on the home view", async () => {
    fake.responder = answer({ "SELECT VERSION()": { columns: ["version", "read_only"], rows: [["10.11.20-MariaDB", 0]] }, SELECT: { columns: ["name"], rows: [] } });
    const first = await ro("--json", "query", "DELETE FROM orders");
    expect(JSON.parse(first.stdout)).toMatchObject({ code: "READ_ONLY" });
    expect(first.exitCode).toBe(2);
    for (const run of [ro, rw]) {
      const { stdout, exitCode } = await run("--json");
      expect(exitCode).toBe(0);
      expect(JSON.parse(stdout)).toMatchObject({ connection: expect.stringContaining("127.0.0.1"), help: expect.any(Array) });
    }
  });

  it("help lines that look like key: value stay strings", () => {
    const lines = ["Run `x` to see: a,b", "42", 'say "hi"', "- dash", "tab\there"];
    expect(decode(helpBlock(lines), { strict: true })).toEqual({ help: lines });
  });

  it("--json wraps help pages that are not TOON", async () => {
    expect(JSON.parse((await ro("--help", "--json")).stdout)["text"]).toContain("usage: mariadb-axi");
    expect(JSON.parse((await rw("exec", "--help", "--json")).stdout)["text"]).toContain("usage: mariadb-rw-axi exec");
  });
});
