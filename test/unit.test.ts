import { execFileSync } from "node:child_process";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { parseArgs } from "../packages/core/src/args.js";
import { cell, columnDefault, uniqueNames } from "../packages/core/src/cells.js";
import { hoistLeadingFlags, READ_COMMANDS } from "../packages/core/src/cli.js";
import { CONNECTION_FLAGS, followUp, rerunHint, shellQuote } from "../packages/core/src/commands/common.js";
import { summarizeGrants } from "../packages/core/src/grants.js";
import { redactSecrets } from "../packages/core/src/secrets.js";
import { parseUrl } from "../packages/core/src/target.js";
import { setTool } from "../packages/core/src/tool.js";
import { classify, classifyReadings, singleStatement } from "../packages/mariadb-rw-axi/src/classify.js";
import { isLoopback, loopbackOnly } from "../packages/mariadb-rw-axi/src/loopback.js";
import { ScriptSplitter, splitScript } from "../packages/mariadb-rw-axi/src/script.js";
import { TOOL } from "../packages/mariadb-rw-axi/src/cli.js";

beforeAll(() => setTool(TOOL));

// Scripted DNS answers for the loopback rule; unset, the real resolver answers.
const dns = vi.hoisted(() => ({ answer: undefined as string[] | undefined }));
vi.mock("node:dns/promises", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:dns/promises")>();
  const lookup = (host: string, options: object) =>
    dns.answer ? Promise.resolve(dns.answer.map((address) => ({ address, family: address.includes(":") ? 6 : 4 }))) : real.lookup(host, options);
  return { ...real, lookup };
});

const text = { name: "c", type: 253 };
const decimal = { name: "c", type: 246 };
const bigint = { name: "c", type: 8 };

describe("cells", () => {
  it("keeps numbers numeric only when they survive the round trip", () => {
    expect(cell("12.50", decimal, false)).toBe(12.5);
    expect(cell("42", bigint, false)).toBe(42);
    expect(cell("9223372036854775807", bigint, false)).toBe("9223372036854775807");
    expect(cell("12.50", text, false)).toBe("12.50");
  });

  it("shrinks blobs and long text", () => {
    expect(cell(Buffer.from([0xde, 0xad]), text, false)).toBe("0xdead");
    expect(cell(Buffer.alloc(100), text, false)).toBe("<blob 100 bytes>");
    expect(cell("x".repeat(250), text, false)).toBe(`${"x".repeat(200)}... (+50 chars; --full)`);
    expect(cell("x".repeat(250), text, true)).toHaveLength(250);
    expect(cell({ a: 1 }, text, false)).toBe('{"a":1}');
    expect(cell(null, text, false)).toBeNull();
  });

  it("de-duplicates column names", () => {
    expect(uniqueNames([{ name: "id", type: 3 }, { name: "id", type: 3 }, { name: "", type: 3 }])).toEqual(["id", "id_2", "?column?"]);
  });
});

describe("secrets", () => {
  it.each([
    ["CREATE USER a IDENTIFIED BY 'pw'", "CREATE USER a IDENTIFIED BY '<redacted>'"],
    ["CREATE USER `a`@`%` IDENTIFIED BY PASSWORD '*D82A1F0E3C4B5A6978D0E1F2A3B4C5D6E7F80912'", "CREATE USER `a`@`%` IDENTIFIED BY PASSWORD '<redacted>'"],
    ["CREATE USER a IDENTIFIED VIA mysql_native_password USING '*D82A1F0E'", "CREATE USER a IDENTIFIED VIA mysql_native_password USING '<redacted>'"],
    ["CREATE USER a IDENTIFIED VIA ed25519 USING PASSWORD('pw') OR unix_socket", "CREATE USER a IDENTIFIED VIA ed25519 USING PASSWORD('<redacted>') OR unix_socket"],
    ["ALTER USER a IDENTIFIED VIA unix_socket OR mysql_native_password USING '*D82A'", "ALTER USER a IDENTIFIED VIA unix_socket OR mysql_native_password USING '<redacted>'"],
    ["SET PASSWORD FOR a = PASSWORD('pw')", "SET PASSWORD FOR a = PASSWORD('<redacted>')"],
    ["CREATE USER a IDENTIFIED WITH 'caching_sha2_password' AS '$A$005$x'", "CREATE USER a IDENTIFIED WITH 'caching_sha2_password' AS '<redacted>'"],
    [
      '{"access":0,"plugin":"mysql_native_password","authentication_string":"*D82A1F0E3C4B5A6978D0E1F2A3B4C5D6E7F80912","auth_or":[{},{"plugin":"ed25519","authentication_string" : "abc\\"d"}]}',
      '{"access":0,"plugin":"mysql_native_password","authentication_string":"<redacted>","auth_or":[{},{"plugin":"ed25519","authentication_string":"<redacted>"}]}',
    ],
    ["ALTER USER a IDENTIFIED BY 'hunter2", "ALTER USER a IDENTIFIED BY '<redacted>'"],
    ["ALTER USER a IDENTIFIED VIA ed25519 USING PASSWORD('hunter", "ALTER USER a IDENTIFIED VIA ed25519 USING PASSWORD('<redacted>'"],
    ["CHANGE MASTER TO MASTER_HOST = 'db1', MASTER_USER = 'repl', MASTER_PASSWORD = 's3cret', MASTER_PORT = 3306", "CHANGE MASTER TO MASTER_HOST = 'db1', MASTER_USER = 'repl', MASTER_PASSWORD = '<redacted>', MASTER_PORT = 3306"],
    ["CREATE USER a IDENTIFIED VIA mysql_native_password USING '*D8' OR ed25519 AS 'x' OR unix_socket", "CREATE USER a IDENTIFIED VIA mysql_native_password USING '<redacted>' OR ed25519 AS '<redacted>' OR unix_socket"],
    ["SET PASSWORD FOR a = OLD_PASSWORD('pw')", "SET PASSWORD FOR a = OLD_PASSWORD('<redacted>')"],
    ["SET PASSWORD = OLD_PASSWORD('pw')", "SET PASSWORD = OLD_PASSWORD('<redacted>')"],
    ["SET PASSWORD FOR 'my app'@'%' = PASSWORD('pw')", "SET PASSWORD FOR 'my app'@'%' = PASSWORD('<redacted>')"],
    ["SET PASSWORD FOR `my app`@localhost = 'hash'", "SET PASSWORD FOR `my app`@localhost = '<redacted>'"],
    [
      "CREATE SERVER s FOREIGN DATA WRAPPER mysql OPTIONS (HOST '10.0.0.1', DATABASE 'shop', USER 'u', PASSWORD 's3cret', PORT 3306)",
      "CREATE SERVER s FOREIGN DATA WRAPPER mysql OPTIONS (HOST '10.0.0.1', DATABASE 'shop', USER 'u', PASSWORD '<redacted>', PORT 3306)",
    ],
    ["ALTER SERVER s OPTIONS (USER 'u', PASSWORD 's3cret')", "ALTER SERVER s OPTIONS (USER 'u', PASSWORD '<redacted>')"],
  ])("redacts %s", (sql, redacted) => {
    expect(redactSecrets(sql)).toBe(redacted);
  });

  it.each([
    "Please REPLACE 'foo' with 'bar'",
    "SELECT * FROM t WHERE x = 1 OR col USING 'utf8mb4'",
    "SELECT CONVERT(name USING 'utf8mb4') FROM users",
    "plain text, no secrets",
    "The PASSWORD 'policy' field and OLD_PASSWORD docs",
    "SELECT * FROM servers WHERE options LIKE '%USER%'",
    "Reset your password for the SERVER s today",
  ])("leaves data alone: %s", (text) => {
    expect(redactSecrets(text)).toBe(text);
  });

  it("redacts hashes in text and JSON cells", () => {
    expect(cell("GRANT USAGE ON *.* TO `ro`@`%` IDENTIFIED BY PASSWORD '*D82A1F0E3C4B5A6978D0E1F2A3B4C5D6E7F80912'", text, false)).toBe(
      "GRANT USAGE ON *.* TO `ro`@`%` IDENTIFIED BY PASSWORD '<redacted>'",
    );
    const json = { name: "Priv", type: 245 };
    expect(cell({ plugin: "mysql_native_password", authentication_string: "*D82A1F0E3C4B5A6978D0E1F2A3B4C5D6E7F80912" }, json, false)).toBe(
      '{"plugin":"mysql_native_password","authentication_string":"<redacted>"}',
    );
    // Redacted before the cut, so a long cell cannot end inside the hash.
    const long = `${"x".repeat(150)} IDENTIFIED BY PASSWORD '*D82A1F0E3C4B5A6978D0E1F2A3B4C5D6E7F80912'`;
    expect(cell(long, text, false)).not.toMatch(/\*D82A/);
  });
});

describe("column defaults", () => {
  it.each([
    ["'paid'", "paid"],
    ["'NULL'", "NULL"],
    ["'it''s'", "it's"],
    ["''", ""],
    ["NULL", null],
    [null, null],
    ["current_timestamp()", "current_timestamp()"],
    ["0", "0"],
    ["(`qty` * 2)", "(`qty` * 2)"],
    ["'a\\\\b'", "a\\b"],
    ["'line1\\nline2\\r'", "line1\nline2\r"],
    ["'nul\\0'", "nul\0"],
    // One left-to-right pass: an escaped backslash before n stays a backslash and an n.
    ["'\\\\n'", "\\n"],
    ["'it''s\\\\'", "it's\\"],
    ["'\\t'", "\\t"],
  ])("COLUMN_DEFAULT %j is %j", (raw, value) => {
    expect(columnDefault(raw)).toBe(value);
  });
});

describe("grants", () => {
  it.each([
    "GRANT SELECT ON `shop`.* TO `agent`@`%` WITH GRANT OPTION",
    "GRANT SELECT ON `shop`.* TO `agent`@`%` WITH GRANT OPTION MAX_QUERIES_PER_HOUR 10",
    "GRANT USAGE ON *.* TO `agent`@`%` WITH MAX_USER_CONNECTIONS 5 GRANT OPTION",
  ])("counts GRANT OPTION anywhere in the WITH clause: %s", (line) => {
    expect(summarizeGrants([line]).write).toContain("GRANT OPTION");
  });

  it("does not count resource limits alone as GRANT OPTION", () => {
    expect(summarizeGrants(["GRANT USAGE ON *.* TO `agent`@`%` WITH MAX_QUERIES_PER_HOUR 10"]).write).toEqual([]);
  });

  it("separates write privileges, column grants, grant option and roles", () => {
    const summary = summarizeGrants([
      "GRANT USAGE ON *.* TO `agent`@`%`",
      "GRANT SELECT, SHOW VIEW ON `shop`.* TO `agent`@`%`",
      "GRANT SELECT (`id`, `email`), UPDATE (`email`) ON `shop`.`customers` TO `agent`@`%` WITH GRANT OPTION",
      "GRANT `reporting`@`%` TO `agent`@`%`",
    ]);
    expect(summary.read).toEqual(["USAGE", "SELECT", "SHOW VIEW"]);
    expect(summary.write).toEqual(["UPDATE", "GRANT OPTION"]);
    expect(summary.roles).toEqual(["reporting@%"]);
  });

  it("treats a SELECT-only account as read-only", () => {
    expect(summarizeGrants(["GRANT SELECT ON `shop`.* TO `ro`@`%`"]).write).toEqual([]);
  });

  it("reads MariaDB SHOW GRANTS: roles, the active role's grants, PUBLIC and monitor privileges", () => {
    const summary = summarizeGrants([
      "GRANT `r_read` TO `ro`@`%`",
      "GRANT PROCESS, BINLOG MONITOR, SLAVE MONITOR ON *.* TO `ro`@`%` IDENTIFIED BY PASSWORD '*D82A1F0E3C4B5A6978D0E1F2A3B4C5D6E7F80912'",
      "GRANT SELECT, EXECUTE ON `pf`.* TO `ro`@`%`",
      "GRANT SELECT (`id`) ON `pf`.`t` TO `ro`@`%`",
      "GRANT USAGE ON *.* TO `r_read`",
      "GRANT SELECT, SHOW VIEW ON `pf`.* TO `r_read`",
      "GRANT INSERT ON `pf`.* TO PUBLIC",
      "SET DEFAULT ROLE `r_read` FOR `ro`@`%`",
    ]);
    expect(summary).toEqual({ read: ["PROCESS", "BINLOG MONITOR", "SLAVE MONITOR", "SELECT", "USAGE", "SHOW VIEW"], write: ["EXECUTE", "INSERT"], roles: ["r_read"] });
    expect(JSON.stringify(summary)).not.toContain("D82A1F0E");
  });

  it("counts EXECUTE as write-capable (definer-rights routines)", () => {
    expect(summarizeGrants(["GRANT SELECT, EXECUTE ON `shop`.* TO `ro`@`%`"]).write).toEqual(["EXECUTE"]);
  });
});

describe("write classification", () => {
  const reason = (sql: string) => classify(singleStatement(sql)).irreversible;

  it.each([
    "DROP TABLE orders",
    "DROP DATABASE IF EXISTS shop",
    "TRUNCATE TABLE sessions",
    "DELETE FROM orders",
    "DELETE FROM orders LIMIT 10",
    "UPDATE orders SET status = 'x'",
    "UPDATE orders SET total = (SELECT 1 FROM t WHERE id = 1)",
    "ALTER TABLE orders DROP COLUMN note",
    "WITH old AS (SELECT id FROM orders) DELETE FROM orders",
    "REPLACE INTO customers (id, name) VALUES (1, 'x')",
    "LOAD DATA INFILE '/tmp/x.csv' REPLACE INTO TABLE t",
    "DELETE s1 FROM subscribers s1 JOIN subscribers s2 ON s1.email = s2.email AND s1.id > s2.id",
    "ALTER TABLE t ALTER COLUMN c DROP DEFAULT, DROP COLUMN d",
    "CREATE OR REPLACE TABLE t (a INT)",
    "CREATE OR REPLACE TEMPORARY TABLE t (a INT)",
    "CREATE OR REPLACE SEQUENCE s",
    "CREATE OR REPLACE DATABASE shop",
    "CREATE OR REPLACE SCHEMA shop",
    "SET STATEMENT max_statement_time=1 FOR DELETE FROM t",
    "SET STATEMENT max_statement_time=1, sql_mode='' FOR TRUNCATE TABLE t",
    "SET STATEMENT max_statement_time = PREVIOUS VALUE FOR s FOR DELETE FROM t",
    "CREATE OR REPLACE USER app IDENTIFIED BY 'x'",
    "CREATE OR REPLACE ROLE reporting",
    "ALTER TABLE events TRUNCATE PARTITION p2025",
    "ALTER TABLE t DISCARD TABLESPACE",
    "PURGE BINARY LOGS TO 'mariadb-bin.000010'",
    "PURGE MASTER LOGS BEFORE '2026-01-01 00:00:00'",
    "RESET MASTER",
    "SET STATEMENT sql_mode = value FOR TRUNCATE t",
  ])("needs --confirm: %s", (sql) => {
    expect(reason(sql)).toBeTruthy();
  });

  it.each([
    "DELETE FROM orders WHERE id = 1",
    "UPDATE orders SET status = 'x' WHERE id = 1",
    "INSERT INTO orders (id) VALUES (1)",
    "INSERT INTO customers (id, name) VALUES (1, 'x') ON DUPLICATE KEY UPDATE name = VALUES(name)",
    "LOAD DATA INFILE '/tmp/x.csv' INTO TABLE t",
    "ALTER TABLE t ALTER COLUMN c DROP DEFAULT",
    "ALTER TABLE orders ADD COLUMN note TEXT",
    "CREATE TABLE t (a INT)",
    "SELECT * FROM orders",
    "CREATE OR REPLACE VIEW v AS SELECT 1",
    "CREATE OR REPLACE DEFINER=`app`@`%` PROCEDURE p() SELECT 1",
    "CREATE OR REPLACE FUNCTION f() RETURNS INT RETURN 1",
    "CREATE OR REPLACE TRIGGER tr BEFORE INSERT ON t FOR EACH ROW SET NEW.a = 1",
    "CREATE OR REPLACE EVENT e ON SCHEDULE EVERY 1 DAY DO SELECT 1",
    "SET STATEMENT max_statement_time=1 FOR DELETE FROM t WHERE id = 1",
    "SET NAMES utf8mb4",
    "RESET QUERY CACHE",
    "RESET SLAVE",
    "ALTER TABLE t IMPORT TABLESPACE",
  ])("runs directly: %s", (sql) => {
    expect(reason(sql)).toBeUndefined();
  });

  it("names the replaced object and classifies the statement inside SET STATEMENT", () => {
    expect(reason("CREATE OR REPLACE TABLE t (a INT)")).toBe("CREATE OR REPLACE TABLE drops the existing table and its data");
    expect(classify(singleStatement("SET STATEMENT max_statement_time=1 FOR DELETE FROM t"))).toEqual({ verb: "delete", irreversible: "DELETE without WHERE affects every row" });
  });

  it("names what partition, tablespace and binary log statements lose", () => {
    expect(reason("ALTER TABLE events TRUNCATE PARTITION p1")).toBe("ALTER ... TRUNCATE PARTITION deletes the partition's rows");
    expect(reason("ALTER TABLE t DISCARD TABLESPACE")).toBe("ALTER ... DISCARD TABLESPACE deletes the tablespace file");
    expect(reason("PURGE BINARY LOGS TO 'b.000002'")).toBe("PURGE ... LOGS deletes binary logs");
    expect(reason("RESET MASTER")).toBe("RESET MASTER deletes all binary logs");
  });

  it("names what CREATE OR REPLACE USER and ROLE lose", () => {
    expect(reason("CREATE OR REPLACE USER app")).toBe("CREATE OR REPLACE USER drops the existing account and its grants");
    expect(reason("CREATE OR REPLACE ROLE r")).toBe("CREATE OR REPLACE ROLE drops the existing role and its grants");
  });

  it("skips NEXT and PREVIOUS VALUE FOR when finding SET STATEMENT's FOR", () => {
    expect(classify(singleStatement("SET STATEMENT max_statement_time = PREVIOUS VALUE FOR s FOR DELETE FROM t")).verb).toBe("delete");
    expect(classify(singleStatement("SET STATEMENT max_statement_time = NEXT VALUE FOR s FOR UPDATE t SET a = 1")).verb).toBe("update");
    expect(classify(singleStatement("SET STATEMENT sql_mode = value FOR TRUNCATE t"))).toEqual({ verb: "truncate", irreversible: "TRUNCATE deletes every row" });
  });

  describe("executable comments, read both ways", () => {
    const both = (sql: string) => classifyReadings(sql, singleStatement(sql));

    it.each([
      ["/*!99999 SELECT */ DELETE FROM t", "delete", "DELETE without WHERE affects every row"],
      ["/*!50700 SELECT */ TRUNCATE t", "truncate", "TRUNCATE deletes every row"],
      ["/*M!999999\\- enable the sandbox mode */ DROP TABLE t", "drop", "DROP TABLE removes the object and its data"],
      ["\n/*M!999999\\- enable the sandbox mode */\nDROP TABLE t", "drop", "DROP TABLE removes the object and its data"],
      ["\uFEFF/*M!999999\\- enable the sandbox mode */\nDROP TABLE t", "drop", "DROP TABLE removes the object and its data"],
      ["/*!50000 DROP TABLE t */", "drop", "DROP TABLE removes the object and its data"],
    ])("%j needs --confirm", (sql, verb, why) => {
      expect(both(sql).classification).toEqual({ verb, irreversible: why });
    });

    it("keeps a versioned SET NAMES a SET that runs directly", () => {
      const readings = both("/*!40101 SET NAMES utf8mb4 */");
      expect(readings.classification).toEqual({ verb: "set" });
      expect(readings.verbs).toEqual(["set"]);
    });

    it("reports the verbs of both readings", () => {
      expect(both("/*!99999 SET @a = 1 */ DELETE FROM t WHERE id = 1").verbs).toEqual(["set", "delete"]);
    });

    it("keeps a routine body one statement in the comment reading", () => {
      expect(both("CREATE PROCEDURE p() BEGIN SELECT 1; DELETE FROM t; END").classification.irreversible).toBeUndefined();
    });
  });

  it("treats a routine body as one statement", () => {
    expect(reason("CREATE PROCEDURE p() BEGIN DELETE FROM t; SELECT 1; END")).toBeUndefined();
  });

  it("refuses several statements and points at import", () => {
    expect(() => singleStatement("DELETE FROM a WHERE id = 1; DROP TABLE b")).toThrow(/one statement per call/);
  });
});

describe("script splitting", () => {
  it("splits like the mariadb client, honouring quotes, comments and DELIMITER", () => {
    const script = [
      "-- header; not a statement",
      "/*!40101 SET NAMES utf8mb4 */;",
      "INSERT INTO t VALUES ('a;b'), ('it''s'), ('back\\\\slash;');",
      "DELIMITER ;;",
      "CREATE FUNCTION f() RETURNS INT DETERMINISTIC BEGIN RETURN 1; END;;",
      "DELIMITER ;",
      "SELECT `odd;name` FROM t; # trailing",
    ].join("\n");
    expect(splitScript(script)).toEqual([
      "-- header; not a statement\n/*!40101 SET NAMES utf8mb4 */",
      "INSERT INTO t VALUES ('a;b'), ('it''s'), ('back\\\\slash;')",
      "CREATE FUNCTION f() RETURNS INT DETERMINISTIC BEGIN RETURN 1; END",
      "SELECT `odd;name` FROM t",
      "# trailing",
    ]);
  });

  it("drops the sandbox line of a mariadb-dump file and keeps /*M! comments inside their statement", () => {
    const dump = [
      "/*M!999999\\- enable the sandbox mode */ ",
      "-- MariaDB dump 10.19-10.11.20-MariaDB, for debian-linux-gnu (x86_64)",
      "/*!40101 SET @OLD_CHARACTER_SET_CLIENT=@@CHARACTER_SET_CLIENT */;",
      "/*M!100616 SET @OLD_NOTE_VERBOSITY=@@NOTE_VERBOSITY, NOTE_VERBOSITY=0 */;",
      "/*M!100000 SELECT 1; SELECT 2 */;",
      "INSERT INTO t VALUES (1);",
    ].join("\n");
    const expected = [
      "-- MariaDB dump 10.19-10.11.20-MariaDB, for debian-linux-gnu (x86_64)\n/*!40101 SET @OLD_CHARACTER_SET_CLIENT=@@CHARACTER_SET_CLIENT */",
      "/*M!100616 SET @OLD_NOTE_VERBOSITY=@@NOTE_VERBOSITY, NOTE_VERBOSITY=0 */",
      "/*M!100000 SELECT 1; SELECT 2 */",
      "INSERT INTO t VALUES (1)",
    ];
    expect(splitScript(dump)).toEqual(expected);
    for (const size of [1, 3, 7, 40]) {
      const splitter = new ScriptSplitter();
      const got: string[] = [];
      for (let i = 0; i < dump.length; i += size) got.push(...splitter.push(dump.slice(i, i + size)));
      got.push(...splitter.end());
      expect(got, `chunks of ${size}`).toEqual(expected);
    }
    // Only as the first line: elsewhere it stays part of the script.
    expect(splitScript("SELECT 1;\n/*M!999999\\- enable the sandbox mode */\nSELECT 2;")).toEqual(["SELECT 1", "/*M!999999\\- enable the sandbox mode */\nSELECT 2"]);
    expect(splitScript("/*M!999999\\- enable the sandbox mode */")).toEqual([]);
  });

  it("fails on an unterminated string instead of guessing", () => {
    expect(() => splitScript("INSERT INTO t VALUES ('x);")).toThrow(/unterminated string/);
  });
});

describe("streaming splitter", () => {
  const script = [
    "/*!40101 SET NAMES utf8mb4 */;",
    "-- comment ; with delimiter",
    "INSERT INTO t VALUES ('a;b', 'it''s', 'back\\\\slash\\';', \"dq;\"), (`x``y`, 2);",
    "# hash comment",
    "DELIMITER ;;",
    "CREATE PROCEDURE p() BEGIN SELECT 1; SELECT '2;'; END;;",
    "DELIMITER ;",
    "SELECT 1--1;",
    "SELECT /* c ; */ 2; SELECT 3",
  ].join("\n");

  it.each(Array.from({ length: 40 }, (_, i) => i + 1))("gives the same statements in chunks of %i chars", (size) => {
    const splitter = new ScriptSplitter();
    const got: string[] = [];
    for (let i = 0; i < script.length; i += size) got.push(...splitter.push(script.slice(i, i + size)));
    got.push(...splitter.end());
    expect(got).toEqual(splitScript(script));
  });

  it("splits the reference script as the mariadb client would", () => {
    const statements = splitScript(script);
    expect(statements).toHaveLength(7);
    expect(statements[3]).toBe("CREATE PROCEDURE p() BEGIN SELECT 1; SELECT '2;'; END");
  });
});

describe("loopback rule", () => {
  it.each(["127.0.0.1", "127.1.2.3", "::1", "::ffff:127.0.0.1"])("accepts %s", (a) => expect(isLoopback(a)).toBe(true));
  it.each(["10.0.0.1", "192.168.1.5", "0.0.0.0", "::", "128.0.0.1"])("refuses %s", (a) => expect(isLoopback(a)).toBe(false));

  const target = { label: "t", source: "profile" as const, port: 3306, user: "root", password: "", tls: false };

  it("refuses a non-loopback host before connecting", async () => {
    await expect(loopbackOnly({ ...target, host: "203.0.113.7" })).rejects.toThrow(/only connects to loopback/);
  });

  it("pins localhost to the resolved loopback address and allows sockets", async () => {
    expect(isLoopback((await loopbackOnly({ ...target, host: "localhost" })).host!)).toBe(true);
    expect(await loopbackOnly({ ...target, socket: "/tmp/mysql.sock" })).toMatchObject({ socket: "/tmp/mysql.sock" });
  });

  describe("with scripted DNS answers", () => {
    const resolve = async (answer: string[], host = "localhost") => {
      dns.answer = answer;
      try {
        return (await loopbackOnly({ ...target, host })).host;
      } finally {
        dns.answer = undefined;
      }
    };

    it("prefers 127.x when localhost resolves to ::1 first, as on macOS", async () => {
      expect(await resolve(["::1", "127.0.0.1"])).toBe("127.0.0.1");
      expect(await resolve(["::1", "127.0.1.1"], "devbox")).toBe("127.0.1.1");
    });

    it("keeps the first address when no IPv4 loopback is among them", async () => {
      expect(await resolve(["::1"])).toBe("::1");
      expect(await resolve(["::1", "::ffff:127.0.0.1"])).toBe("::1");
    });

    it("still refuses a name with any address outside loopback", async () => {
      await expect(resolve(["::1", "127.0.0.1", "10.0.0.5"], "mixed")).rejects.toThrow(/refusing host 'mixed' \(10\.0\.0\.5\)/);
    });
  });
});

describe("connection URLs", () => {
  it("parses user, password, host, port, database and options", () => {
    expect(parseUrl("mariadb://app%40x:p%3Ass@db.example.test:3307/shop?tls=true", "X")).toMatchObject({
      user: "app@x",
      password: "p:ss",
      host: "db.example.test",
      port: 3307,
      database: "shop",
      tls: true,
    });
    expect(parseUrl("mariadb://root@localhost/?socket=/tmp/m.sock", "X")).toMatchObject({ socket: "/tmp/m.sock", port: 3306 });
  });

  it("accepts mysql:// as an alias", () => {
    expect(parseUrl("mysql://root:pw@127.0.0.1:3307/shop", "X")).toMatchObject({ user: "root", password: "pw", host: "127.0.0.1", port: 3307, database: "shop" });
  });

  it("never echoes the URL in errors", () => {
    expect(() => parseUrl("postgres://u:hunter2@h/db", "X")).toThrow(/must start with mariadb:\/\//);
    try {
      parseUrl("mariadb://:hunter2@h/db", "X");
    } catch (error) {
      expect(String(error)).not.toContain("hunter2");
    }
  });
});

describe("hoistLeadingFlags", () => {
  const hoist = (...argv: string[]) => hoistLeadingFlags(argv, { ...READ_COMMANDS, db: READ_COMMANDS["query"] });
  it("moves flags written before the command or bare SQL after it and its arguments", () => {
    expect(hoist("--profile", "staging", "databases")).toEqual(["databases", "--profile", "staging"]);
    expect(hoist("-p", "dev", "db", "drop", "x")).toEqual(["db", "drop", "x", "-p", "dev"]);
    expect(hoist("-p", "dev", "-d", "shop", "query", "SELECT 1")).toEqual(["query", "SELECT 1", "-p", "dev", "-d", "shop"]);
    expect(hoist("--full", "SELECT * FROM orders")).toEqual(["SELECT * FROM orders", "--full"]);
  });
  it("keeps them before a -- terminator and never takes a flag's value for the command", () => {
    expect(hoist("-d", "shop", "query", "--", "-1")).toEqual(["query", "-d", "shop", "--", "-1"]);
    expect(hoist("-d", "tables", "tables")).toEqual(["tables", "-d", "tables"]);
  });
  it("runs flags without a command as the home view", () => {
    expect(hoist("--profile", "dev")).toEqual(["home", "--profile", "dev"]);
    expect(hoist("-d", "tables")).toEqual(["home", "-d", "tables"]);
  });
  it("leaves help, version, stdin and commands that come first alone", () => {
    expect(hoist("--help", "query")).toEqual(["--help", "query"]);
    expect(hoist("-p", "dev", "--help")).toEqual(["-p", "dev", "--help"]);
    expect(hoist("-v")).toEqual(["-v"]);
    expect(hoist("-", "query")).toEqual(["-", "query"]);
    expect(hoist("tables", "-p", "dev")).toEqual(["tables", "-p", "dev"]);
  });
});

describe("hint commands", () => {
  const parse = (...args: string[]) =>
    parseArgs(args, [...CONNECTION_FLAGS, { name: "--limit" }, { name: "--file" }, { name: "--confirm", boolean: true }], "mariadb-rw-axi query");

  it("quotes for a POSIX shell only when needed", () => {
    expect(shellQuote("shop_test")).toBe("shop_test");
    expect(shellQuote("/tmp/dump-2026.sql")).toBe("/tmp/dump-2026.sql");
    expect(shellQuote("it's")).toBe("'it'\\''s'");
    expect(shellQuote("$HOME")).toBe("'$HOME'");
    expect(shellQuote("=x")).toBe("'=x'");
    expect(shellQuote("")).toBe("''");
  });

  it("carries -p and -d into follow-up commands", () => {
    expect(followUp(parse("-p", "staging", "--database=my shop"), "describe <table>")).toBe("mariadb-rw-axi describe <table> -p staging -d 'my shop'");
    expect(followUp(parse("--profile", "staging", "-d", "shop"), "databases", { database: false })).toBe("mariadb-rw-axi databases -p staging");
    expect(followUp(parse("SELECT 1"), "doctor")).toBe("mariadb-rw-axi doctor");
  });

  it("rebuilds the command with flags replaced in place, added or removed", () => {
    const rerun = (args: string[], set: Record<string, string | true | null>) => rerunHint(parse(...args), set, "again");
    expect(rerun(["SELECT 1", "--limit=5", "-p", "dev"], { "--limit": "72" })).toBe("Run `mariadb-rw-axi query 'SELECT 1' --limit 72 -p dev` again");
    expect(rerun(["-d", "shop", "--file", "fix.sql"], { "--database": null, "--confirm": true })).toBe("Run `mariadb-rw-axi query --file fix.sql --confirm` again");
    expect(rerun(["--", "-1"], { "--limit": "2" })).toBe("Run `mariadb-rw-axi query --limit 2 -- -1` again");
  });

  it("never repeats a password", () => {
    expect(rerunHint(parse("UPDATE users SET password = 'hunter2'"), { "--confirm": true }, "to execute")).toBe("Rerun the same command with --confirm to execute");
  });

  it("gives back the same argv through sh", () => {
    const args = ["SELECT 'it''s', \"q\", `id`, '$HOME', '\\n', '!*' FROM t WHERE a = 'ü'\n  AND b = 1 -- note", "-d", "my shop", "--", "--limit"];
    const hint = rerunHint(parse(...args), { "--limit": "3" }, "now");
    const command = hint.slice("Run `".length, -"` now".length);
    const printed = execFileSync("/bin/sh", ["-c", command.replace(/^mariadb-rw-axi query /, "printf '%s\\0' ")], { encoding: "utf-8" });
    expect(printed.split("\0").slice(0, -1)).toEqual([args[0], "-d", "my shop", "--limit", "3", "--", "--limit"]);
  });
});
