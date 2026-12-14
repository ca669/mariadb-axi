import { describe, expect, it } from "vitest";
import { AxiError } from "../packages/core/src/errors.js";
import { assertReadOnly, mainVerb, statements, tokenize } from "../packages/core/src/sql.js";

function refusal(sql: string): string | undefined {
  try {
    assertReadOnly(sql);
    return undefined;
  } catch (error) {
    if (!(error instanceof AxiError)) throw error;
    return `${error.code}: ${error.message}`;
  }
}

describe("read-only guard - allowed", () => {
  it.each([
    "SELECT 1",
    "select * from orders where id = 1",
    "SELECT 1;",
    "  SELECT 1 ;  -- trailing comment",
    "(SELECT 1) UNION (SELECT 2)",
    "WITH recent AS (SELECT * FROM orders) SELECT * FROM recent",
    "WITH RECURSIVE n (i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 5) SELECT i FROM n",
    "WITH a AS (SELECT 1), b (x) AS (SELECT 2) (SELECT * FROM a)",
    "SHOW TABLES",
    "SHOW CREATE TABLE orders",
    "SHOW FULL PROCESSLIST",
    "DESC orders",
    "DESCRIBE orders",
    "EXPLAIN SELECT * FROM orders",
    // Optimizer hints are plain comments on MariaDB.
    "/*+ SET_VAR(max_statement_time=0) */ SELECT 1",
    "SELECT /*+ MAX_EXECUTION_TIME(1) RESOURCE_GROUP(rg) */ 1",
    "EXPLAIN EXTENDED SELECT 1",
    "VALUES (1), (2)",
    "WITH v AS (SELECT 1) VALUES (1)",
    "SELECT LASTVAL(s)",
    "SELECT PREVIOUS VALUE FOR s",
    "SELECT next_value, nextval FROM t",
    "SELECT 'DROP TABLE x; INTO OUTFILE' AS s",
    "SELECT `into`, `lock`, `sleep` FROM t",
    "SELECT COUNT(*), MAX(`id`), `col`+1 FROM t WHERE x IN (1, 2)",
    "SELECT innodb_col FROM information_schema.innodb_trx",
    "SELECT sleep, benchmark, get_lock FROM t",
    "CHECKSUM TABLE orders, customers",
    "EXPLAIN FORMAT=JSON SELECT * FROM orders",
    "EXPLAIN FOR CONNECTION 42",
    'SELECT "it\'s" AS s',
    "SELECT 'it''s' AS s",
    "SELECT * FROM t WHERE note = 'a;b'",
    "SELECT /* a plain comment; DROP TABLE x */ 1",
    "SELECT /*M plain comment */ 1",
    "SELECT 1 # comment ; DROP\n",
    "SELECT @@version, @x := 1",
    "SELECT CAST(x AS CHAR CHARACTER SET utf8mb4) FROM t",
    "SELECT created_at, updated_by, drop_reason FROM t",
    "SELECT 1--1",
    "SELECT * FROM t ORDER BY id DESC LIMIT 5",
    "SHOW ANALYZE FOR 42",
    "SHOW ANALYZE FORMAT=JSON FOR 42",
    "SELECT 0x1F, 0b101, 1.5e-3, .5, 1e10 FROM t",
    "SELECT \"col\" FROM t",
    'SELECT "a""b" FROM t',
    "SELECT 1 --\tcomment\n",
    "SELECT 1 --",
    // `/*m!` (lower case) is a plain comment on the server.
    "SELECT 1 /*m! , 2 */",
    // Digits straight into identifier characters are one identifier.
    "SELECT 1into",
    "SELECT 9lock FROM t",
    "SELECT 0x1fg, 0b102 FROM t",
    "SELECT 1 AS [x y]",
    "SELECT 1 AS [a]]b]",
  ])("%s", (sql) => {
    expect(refusal(sql)).toBeUndefined();
  });
});

describe("read-only guard - refused", () => {
  it.each([
    ["DROP TABLE orders", "'DROP' statements"],
    ["INSERT INTO t VALUES (1)", "'INSERT'"],
    ["UPDATE t SET a = 1", "'UPDATE'"],
    ["DELETE FROM t", "'DELETE'"],
    ["REPLACE INTO t VALUES (1)", "'REPLACE'"],
    ["CREATE TABLE t (a INT)", "'CREATE'"],
    ["ALTER TABLE t ADD c INT", "'ALTER'"],
    ["TRUNCATE t", "'TRUNCATE'"],
    ["SET GLOBAL max_connections = 1", "'SET'"],
    ["SET SESSION tx_read_only = OFF", "'SET'"],
    ["SET STATEMENT max_statement_time=0 FOR SELECT 1", "SET STATEMENT ... FOR changes session variables"],
    ["BACKUP STAGE START", "'BACKUP'"],
    ["BACKUP LOCK t", "'BACKUP'"],
    ["TABLE t", "'TABLE'"],
    ["FLUSH TABLES", "'FLUSH'"],
    ["KILL 42", "'KILL'"],
    ["SHUTDOWN", "'SHUTDOWN'"],
    ["CALL p()", "'CALL'"],
    ["DO SLEEP(1)", "'DO'"],
    ["HANDLER t OPEN", "'HANDLER'"],
    ["LOCK TABLES t READ", "'LOCK'"],
    ["GRANT ALL ON *.* TO x", "'GRANT'"],
    ["USE other", "'USE'"],
    ["LOAD DATA INFILE '/x' INTO TABLE t", "'LOAD'"],
    ["ANALYZE TABLE t", "ANALYZE TABLE rewrites table statistics"],
    ["ANALYZE NO_WRITE_TO_BINLOG TABLE t", "ANALYZE TABLE rewrites table statistics"],
    ["ANALYZE SELECT 1", "explain --analyze"],
    ["ANALYZE FORMAT=JSON SELECT 1", "explain --analyze"],
    ["ANALYZE UPDATE t SET a=1", "explain --analyze"],
    ["SELECT 1; DROP TABLE t", "one statement per call"],
    ["SELECT 1; SELECT 2", "one statement per call"],
    ["SELECT * INTO OUTFILE '/tmp/x' FROM t", "INTO"],
    ["SELECT * FROM t INTO DUMPFILE '/tmp/x'", "INTO"],
    ["SELECT 1 INTO @v", "INTO"],
    ["SELECT * FROM t FOR UPDATE", "FOR UPDATE"],
    ["SELECT * FROM t FOR SHARE", "FOR SHARE"],
    ["SELECT * FROM t LOCK IN SHARE MODE", "LOCK"],
    ["SELECT SLEEP(10)", "SLEEP"],
    ["SELECT sleep (10)", "SLEEP"],
    ["SELECT BENCHMARK(1e9, MD5('x'))", "BENCHMARK"],
    ["SELECT GET_LOCK('x', 10)", "GET_LOCK"],
    ["SELECT RELEASE_ALL_LOCKS()", "RELEASE_ALL_LOCKS"],
    ["SELECT LOAD_FILE('/etc/passwd')", "LOAD_FILE"],
    ["SELECT MASTER_POS_WAIT('f', 4)", "replication"],
    ["SELECT MASTER_GTID_WAIT('0-1-1')", "replication"],
    ["SELECT NEXTVAL(s)", "NEXTVAL advances a sequence"],
    ["SELECT NEXT VALUE FOR s", "NEXT VALUE FOR advances a sequence"],
    ["SELECT SETVAL(s, 5)", "SETVAL changes a sequence"],
    // Quoted names still call the built-in (and "x" under ANSI_QUOTES).
    ["SELECT `sleep`(10)", "SLEEP"],
    ["SELECT `Get_Lock` ('x', 1)", "GET_LOCK"],
    ['SELECT "sleep"(10)', "SLEEP"],
    // Loadable functions (lib_mysqludf_sys) that change server state inside a read-only transaction.
    ["SELECT sys_exec('id')", "loadable function"],
    ["SELECT `sys_eval`('id')", "loadable function"],
    ["EXPLAIN ANALYZE SELECT * FROM t", "ANALYZE"],
    ["DESCRIBE ANALYZE SELECT 1", "ANALYZE"],
    ["WITH x AS (SELECT 1) DELETE FROM t", "WITH ... DELETE"],
    ["WITH x AS (SELECT 1) UPDATE t SET a = 1", "WITH ... UPDATE"],
    ["/*!50000 DROP TABLE t */", "executable comments"],
    ["SELECT 1 /*!50000 ; DROP TABLE t */", "executable comments"],
    ["SELECT id FROM t /*M! INTO OUTFILE '/tmp/x' */", "executable comments (/*! ... */ and /*M! ... */)"],
    ["SELECT 1 /*M!100000 , 3 */", "executable comments"],
    ["EXPLAIN UPDATE orders SET status = 'x' WHERE id = 1", "EXPLAIN UPDATE needs a write session"],
    ["EXPLAIN EXTENDED UPDATE t SET a=1", "EXPLAIN UPDATE needs a write session"],
    ["EXPLAIN PARTITIONS DELETE FROM t", "EXPLAIN DELETE"],
    ["EXPLAIN FORMAT=JSON DELETE FROM orders WHERE id = 1", "EXPLAIN DELETE"],
    ["DESCRIBE INSERT INTO t VALUES (1)", "EXPLAIN INSERT"],
    ["CHECKSUM orders", "only CHECKSUM TABLE"],
    // Hides a second statement from a lexer that honours backslash escapes, but
    // not from a server running NO_BACKSLASH_ESCAPES.
    ["SELECT 'a\\' ; DROP TABLE t; -- '", "one statement per call"],
    // `--` before DEL or U+00A0 is not a comment on the server.
    ["SELECT * FROM t --\x7f /*\nINTO OUTFILE '/tmp/x' -- */", "INTO"],
    ["SELECT 1 AS \u00a0 FROM t HAVING 1 --\u00a0 INTO OUTFILE '/tmp/x'", "INTO"],
    // Words right after a number are separate tokens.
    ["SELECT id FROM t WHERE id = 1.lock in share mode", "LOCK"],
    ["SELECT 1.into @a", "INTO"],
    ["SELECT id FROM t WHERE id = 1e0for update", "FOR UPDATE"],
    ["SELECT id FROM t WHERE id = .5for update", "FOR UPDATE"],
    // ANSI_QUOTES: "..." is an identifier where a backslash escapes nothing.
    ["SELECT 1 AS \"\\\", '\\' -- ', SLEEP(1)\n# \"", "SLEEP"],
    // Oracle mode: seq.nextval without parentheses.
    ["SELECT s.nextval FROM dual", "NEXTVAL advances a sequence"],
    ["SELECT s.`nextval` FROM dual", "NEXTVAL advances a sequence"],
    ['SELECT s."NEXTVAL" FROM dual', "NEXTVAL advances a sequence"],
    ["SELECT db.s.`NextVal` FROM dual", "NEXTVAL advances a sequence"],
    // sql_mode MSSQL: [...] is an identifier, so the quote inside it opens nothing.
    ["SELECT 1 AS [a'] INTO OUTFILE '/tmp/x' -- '", "INTO"],
    ["SELECT [sleep](1)", "SLEEP"],
    ["SELECT spider_direct_sql('DELETE FROM t', 't', 'srv \"s\"')", "loadable function"],
    ["SELECT spider_bg_direct_sql('x', 't', 'srv')", "loadable function"],
    ["SELECT spider_copy_tables('t', '0', '1')", "loadable function"],
    ["SELECT spider_flush_table_mon_cache()", "loadable function"],
    ["SELECT jfile_make('[]', '/tmp/x.json')", "loadable function"],
    ["SELECT bfile_make('[]', '/tmp/x.json')", "loadable function"],
    ["SELECT jfile_convert('/tmp/a.json', '/tmp/b.json', 100)", "loadable function that can change server state"],
    ["SELECT jfile_bjson('/tmp/a.json', '/tmp/b.bjson', 100)", "loadable function that can change server state"],
    ["SELECT bfile_bjson('/tmp/a.json', '/tmp/b.bjson', 100)", "loadable function that can change server state"],
    ["SELECT sys_set('V', 'x')", "loadable function that can change server state"],
    ["SELECT spider_ping_table('t', '', 0, 0, '', 0, 0, 0, 0, 0)", "loadable function that can change server state"],
    ["SELECT mroonga_command('table_remove t')", "loadable function that can change server state"],
    ["SELECT json_file('/etc/passwd')", "reads files from the server host"],
    ["SELECT `JBIN_FILE`('/etc/passwd')", "reads files from the server host"],
    ["SELECT WSREP_SYNC_WAIT_UPTO_GTID('0-1-1')", "replication"],
    ["SHOW ANALYZE FOR 1 INTO @x", "INTO"],
  ])("%s", (sql, reason) => {
    const message = refusal(sql);
    expect(message).toMatch(/^READ_ONLY: refused by the read-only guard/);
    expect(message).toContain(reason);
  });

  it.each([
    ["", "empty"],
    ["   -- only a comment", "empty"],
    ["SELECT 'unterminated", "unterminated string"],
    ["SELECT `unterminated", "unterminated quoted identifier"],
    ["SELECT 1 /* open", "unterminated comment"],
    ["SELECT 1 /*!50000 open", "unterminated"],
    ["SELECT 1 /*M!100000 open", "unterminated"],
    ["SELECT 1 /*! /*M! 2 */", "nested executable comment"],
    ["SELECT * FROM people WHERE name = 'O\\'Brien'", "double the quote"],
    ['SELECT "it\\"s"', "double the quote"],
    ["SELECT 1 AS [a", "unbalanced [ reads as an identifier under sql_mode MSSQL"],
    ["SELECT '\0'", "NUL"],
  ])("rejects malformed SQL: %j", (sql, reason) => {
    const message = refusal(sql);
    expect(message).toMatch(/^VALIDATION_ERROR/);
    expect(message).toContain(reason);
  });
});

describe("tokenizer", () => {
  it("drops comments and keeps quoted text opaque", () => {
    const { tokens } = tokenize("SELECT `a b`, 'x;y' -- c\n FROM t /* d */");
    expect(tokens.map((t) => `${t.kind}:${t.text}`)).toEqual(["word:select", "ident:`a b`", "punct:,", "string:'x;y'", "word:from", "word:t"]);
  });

  it("lexes the body of an executable comment as code", () => {
    const result = tokenize("/*!40101 SET NAMES utf8 */");
    expect(result.executableComment).toBe(true);
    expect(result.tokens.map((t) => t.text)).toEqual(["set", "names", "utf8"]);
  });

  it("lexes MariaDB-only executable comments as code too", () => {
    const result = tokenize("SELECT 1 /*M!100000 , 3 */");
    expect(result.executableComment).toBe(true);
    expect(result.tokens.map((t) => t.text)).toEqual(["select", "1", ",", "3"]);
  });

  it("drops optimizer hints like any other comment", () => {
    const result = tokenize("SELECT /*+ SET_VAR(max_statement_time=0) */ 1");
    expect(result.executableComment).toBe(false);
    expect(result.tokens.map((t) => t.text)).toEqual(["select", "1"]);
  });

  it("reads digit-led tokens as the server does", () => {
    const lex = (sql: string) => tokenize(sql).tokens.map((t) => `${t.kind}:${t.text}`);
    expect(lex("1into 9Lock 1abc 1.lock 1e0for 1e-5 .5for 1.5e3x 1ea 0x1F 0x1fg 0b10 0b102 0x 42")).toEqual([
      "word:1into",
      "word:9lock",
      "word:1abc",
      "number:1.",
      "word:lock",
      "number:1e0",
      "word:for",
      "number:1e-5",
      "number:.5",
      "word:for",
      "number:1.5e3",
      "word:x",
      "word:1ea",
      "number:0x1F",
      "word:0x1fg",
      "number:0b10",
      "word:0b102",
      "word:0x",
      "number:42",
    ]);
  });

  it("lexes /*m! as a plain comment and [..] only under MSSQL", () => {
    expect(tokenize("SELECT 1 /*m! , 2 */").tokens.map((t) => t.text)).toEqual(["select", "1"]);
    expect(tokenize("SELECT [a'] x", { backslashEscapes: true, msBrackets: true }).tokens.map((t) => `${t.kind}:${t.text}`)).toEqual(["word:select", "ident:[a']", "word:x"]);
  });

  it("drops executable comment bodies in the comment reading", () => {
    const code = tokenize("/*!99999 SELECT */ DELETE FROM t");
    expect(code.tokens.map((t) => t.text)).toEqual(["select", "delete", "from", "t"]);
    const comment = tokenize("/*!99999 SELECT */ DELETE FROM t /*M!100000 x */", { backslashEscapes: true, executable: "comment" });
    expect(comment.executableComment).toBe(true);
    expect(comment.tokens.map((t) => t.text)).toEqual(["delete", "from", "t"]);
  });

  it("treats non-ASCII spaces as identifier characters, like the server", () => {
    expect(tokenize("a\u00a0b c").tokens.map((t) => t.text)).toEqual(["a\u00a0b", "c"]);
  });

  it("lexes double quotes as identifiers under ANSI_QUOTES", () => {
    const { tokens } = tokenize('SELECT "a\\", \'b\\\'c\'', { backslashEscapes: true, ansiQuotes: true });
    expect(tokens.map((t) => `${t.kind}:${t.text}`)).toEqual(["word:select", 'ident:"a\\"', "punct:,", "string:'b\\'c'"]);
  });

  it("finds the verb behind a WITH clause", () => {
    const verb = (sql: string) => mainVerb(statements(tokenize(sql).tokens)[0]!);
    expect(verb("WITH a AS (SELECT 1), b AS (SELECT 2) DELETE FROM t")).toBe("delete");
    expect(verb("WITH RECURSIVE a (x) AS (SELECT 1) SELECT * FROM a")).toBe("select");
    expect(verb("((SELECT 1))")).toBe("select");
  });
});
