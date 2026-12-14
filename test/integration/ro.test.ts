import { mkdtempSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ro } from "../helpers.js";
import { fileInContainer, hinted, rootUrl, scalar, scratchDatabase, serverPort, shell, spawnCli, sql } from "./db.js";

const DB = "axi_it_ro";
const RO_USER = "axi_it_reader";
const NOPW_USER = "axi_it_nopw";
const FIND_DB = "axi_it_find";

/** Everything the deny tests could damage, as one comparable value. */
const snapshot = async () => ({
  tables: await sql("SELECT TABLE_NAME AS t FROM information_schema.TABLES WHERE TABLE_SCHEMA = ? ORDER BY 1", undefined, [DB]),
  customers: await sql("SELECT * FROM customers ORDER BY id", DB),
  orders: await sql("SELECT * FROM orders ORDER BY id", DB),
});

beforeAll(async () => {
  // Created first: scratchDatabase points the default connection at the last database it makes.
  await scratchDatabase(FIND_DB, ["CREATE TABLE voucherProviderReasonGatings (id INT PRIMARY KEY, Gating_Rule VARCHAR(10), `pct%x` INT)"]);
  await scratchDatabase(DB, [
    "CREATE TABLE customers (id INT PRIMARY KEY, name VARCHAR(40) NOT NULL COMMENT 'display name', KEY by_name (name))",
    "CREATE TABLE orders (id INT PRIMARY KEY AUTO_INCREMENT, customer_id INT NOT NULL, total DECIMAL(10,2), FOREIGN KEY (customer_id) REFERENCES customers(id))",
    "CREATE VIEW big_spenders AS SELECT customer_id, SUM(total) AS spent FROM orders GROUP BY customer_id HAVING spent > 10",
    `CREATE TABLE kinds (id INT PRIMARY KEY, n BIGINT, huge BIGINT UNSIGNED, exact DECIMAL(30,10), price DECIMAL(10,2), dt DATETIME, d DATE,
       j JSON, b BLOB, small VARBINARY(4), long_text TEXT, uni VARCHAR(20))`,
    "CREATE TABLE seq (n INT PRIMARY KEY)",
    "CREATE SEQUENCE order_seq",
    "INSERT INTO customers VALUES (1, 'Ada'), (2, 'Linus')",
    "INSERT INTO orders (customer_id, total) VALUES (1, 9.90), (1, 15.00), (2, 3.50)",
    `INSERT INTO kinds VALUES (1, -42, 18446744073709551615, 12345678901234567890.1234567890, 9.90, '2026-01-02 03:04:05', '2026-01-02',
       JSON_OBJECT('k', 1), REPEAT('x', 100), 0x01020304, REPEAT('e', 300), '日本🙂'),
       (2, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL)`,
    "INSERT INTO seq SELECT seq FROM seq_1_to_1000",
    "CREATE FUNCTION bump() RETURNS INT DETERMINISTIC MODIFIES SQL DATA BEGIN INSERT INTO customers VALUES (99, 'x'); RETURN 1; END",
    "CREATE PROCEDURE wipe() MODIFIES SQL DATA DELETE FROM orders",
    "ANALYZE TABLE seq",
  ]);
  for (const user of [RO_USER, NOPW_USER]) await sql(`DROP USER IF EXISTS ${user}`);
  await sql(`CREATE USER ${RO_USER} IDENTIFIED BY 'reader-pw'`);
  await sql(`GRANT SELECT, SHOW VIEW ON ${DB}.* TO ${RO_USER}`);
  await sql(`CREATE USER ${NOPW_USER}`);
  await sql(`GRANT SELECT ON ${DB}.* TO ${NOPW_USER}`);
});

afterAll(async () => {
  for (const user of [RO_USER, NOPW_USER]) await sql(`DROP USER IF EXISTS ${user}`);
  await sql(`DROP DATABASE IF EXISTS ${FIND_DB}`);
});

describe("home", () => {
  it("shows the server and the default database's tables", async () => {
    const { stdout, exitCode } = await ro();
    expect(exitCode).toBe(0);
    expect(stdout).toMatch(/\nmode: READ-ONLY/);
    expect(stdout).toMatch(/\nserver: MariaDB 10\.11\.\d+\n/);
    expect(stdout).toMatch(new RegExp(`\\ndatabase: ${DB} - 5 tables; 1 views; \\d[\\d.]* [KMG]?B\\n`));
    expect(stdout).toContain("tables[6]: big_spenders,customers,kinds,orders,order_seq,seq\n");
    expect(stdout).toContain("Run `mariadb-axi tables` for row estimates and sizes; `mariadb-axi describe <table>` for columns and indexes");
    expect(stdout).not.toContain(new URL(rootUrl()).password);
  });

  it("lists the databases the account can see without a default, and takes -d", async () => {
    process.env["MARIADB_AXI_URL"] = `mariadb://${RO_USER}:reader-pw@127.0.0.1:${serverPort()}`;
    try {
      const top = await ro();
      expect(top.exitCode).toBe(0);
      expect(top.stdout).toMatch(new RegExp(`\\ndatabases\\[1\\]\\{name,tables,size\\}:\\n  ${DB},6,`));
      expect(top.stdout).toContain("Run `mariadb-axi tables -d <database>` to list a database's tables");
      const one = await ro("-d", DB);
      expect(one.stdout).toMatch(/^bin: /);
      expect(one.stdout).toContain(`database: ${DB} - 5 tables; 1 views; `);
      expect(one.stdout).toContain(`Run \`mariadb-axi tables -d ${DB}\` for row estimates and sizes`);
      const missing = await ro("-d", "axi_it_nowhere");
      expect(missing.exitCode).toBe(0);
      expect(missing.stdout).toContain("database: axi_it_nowhere - not found or not visible to this account");
      expect(missing.stdout).toContain("Run `mariadb-axi databases` to list databases");
    } finally {
      process.env["MARIADB_AXI_URL"] = rootUrl(DB);
    }
  });

  it("reports what it cannot reach instead of failing", async () => {
    process.env["MARIADB_AXI_URL"] = `mariadb://${RO_USER}:wrong-pw@127.0.0.1:${serverPort()}/${DB}`;
    try {
      const { stdout, exitCode } = await ro();
      expect(exitCode).toBe(0);
      expect(stdout).toMatch(/\nlive: "?unavailable - Access denied for user/);
      expect(stdout).toContain("Run `mariadb-axi doctor` to diagnose");
      expect(stdout).not.toContain("wrong-pw");
    } finally {
      process.env["MARIADB_AXI_URL"] = rootUrl(DB);
    }
  });
});

describe("listing and schema", () => {
  it("databases hides system schemas unless --all", async () => {
    const plain = await ro("databases");
    expect(plain.stdout).toMatch(new RegExp(`\\n  ${DB},6,`));
    expect(plain.stdout).not.toMatch(/\n  mysql,/);
    expect(plain.stdout).toContain("hidden: 4 system schemas (--all)");
    expect((await ro("databases", "--all")).stdout).toMatch(/\n  mysql,\d+,/);
  });

  it("tables counts views apart and sorts by size or rows", async () => {
    const { stdout } = await ro("tables");
    expect(stdout).toContain(`database: ${DB}\ntotal: 5 tables; 1 views;`);
    expect(stdout).toContain("big_spenders,view,null,null");
    expect(stdout).toMatch(/\n {2}order_seq,sequence,\d+,/);
    expect((await ro("tables", "--sort", "rows")).stdout).toMatch(/tables\[6\]\{name,kind,rows_est,size\}:\n {2}seq,table,1000,/);
    const cut = await ro("tables", "--fields", "engine,comment", "--limit", "1");
    expect(cut.stdout).toContain("Showing 1 of 6 - Run `mariadb-axi tables --fields engine,comment --limit 6` to list all");
    expect(shell(hinted(cut.stdout, "to list all")).stdout).toContain("tables[6]{name,kind,rows_est,size,engine,comment}:");
  });

  it("tables takes -d and reports an unknown database", async () => {
    expect((await ro("tables", "-d", "mysql")).stdout).toContain("database: mysql");
    const missing = await ro("tables", "-d", "axi_it_nowhere");
    expect(missing.exitCode).toBe(1);
    expect(missing.stdout).toContain("code: NOT_FOUND");
  });

  it("names the rerun with --database", async () => {
    process.env["MARIADB_AXI_URL"] = rootUrl();
    try {
      const { stdout, exitCode } = await ro("query", "SELECT * FROM customers");
      expect(exitCode, stdout).toBe(1);
      expect(stdout).toContain("Run `mariadb-axi query 'SELECT * FROM customers' --database <database>` to pick a database");
      expect(stdout).toContain("Run `mariadb-axi databases` to list the databases");
    } finally {
      process.env["MARIADB_AXI_URL"] = rootUrl(DB);
    }
  });

  it("unknown tables and databases name the next step", async () => {
    const table = await ro("query", "SELECT * FROM nope");
    expect(table.exitCode, table.stdout).toBe(1);
    expect(table.stdout).toContain("Run `mariadb-axi tables -d axi_it_ro` to list its tables");
    expect(table.stdout).toContain("Run `mariadb-axi find <name>` to search table and column names");
    const database = await ro("tables", "-d", "nope_db");
    expect(database.exitCode, database.stdout).toBe(1);
    expect(database.stdout).toContain("Run `mariadb-axi databases` to list the databases");
  });

  it("describe shows columns, indexes, foreign keys and back references", async () => {
    const orders = await ro("describe", "orders");
    expect(orders.stdout).toMatch(new RegExp(`^table:\\n  name: ${DB}\\.orders\\n  rows_est: \\d+\\n  size: `));
    expect(orders.stdout).toContain("foreign_keys[1]{name,columns,references,on_delete,on_update}:\n  orders_ibfk_1,customer_id,customers(id),RESTRICT,RESTRICT");
    const customers = await ro("describe", `${DB}.customers`);
    expect(customers.stdout).toContain("columns[2]{name,type,nullable,key,default,extra,comment}:");
    expect(customers.stdout).toContain("name,varchar(40),false,MUL,null,null,display name");
    expect(customers.stdout).toContain("indexes[2]{name,columns,unique}:\n  PRIMARY,id,true\n  by_name,name,false");
    expect(customers.stdout).toContain("referenced_by[1]{table,columns}:\n  orders,customer_id");
    expect((await ro("describe", "big_spenders")).stdout).toContain("kind: view");
    const seq = await ro("describe", "order_seq");
    expect(seq.stdout).toContain("kind: sequence");
    expect(seq.stdout).toContain("next_not_cached_value,bigint(21),false,null,null,null");
  });

  it("describe shows MariaDB column defaults as values", async () => {
    await sql(
      `CREATE TABLE defaults (id INT PRIMARY KEY, status VARCHAR(20) NOT NULL DEFAULT 'paid', note VARCHAR(20) NULL, word VARCHAR(20) DEFAULT 'NULL',
         quote VARCHAR(20) DEFAULT 'it''s', created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP, qty INT NOT NULL DEFAULT 0)`,
      DB,
    );
    try {
      const { stdout } = await ro("describe", "defaults", "--json");
      const columns = (JSON.parse(stdout) as { columns: Array<{ name: string; default: unknown }> }).columns;
      expect(Object.fromEntries(columns.map((c) => [c.name, c.default]))).toEqual({
        id: null,
        status: "paid",
        note: null,
        word: "NULL",
        quote: "it's",
        created_at: "current_timestamp()",
        qty: "0",
      });
    } finally {
      await sql("DROP TABLE defaults", DB);
    }
  });

  it("describe lists only the table's own CHECK constraints", async () => {
    await sql("CREATE TABLE ck_a (x INT CHECK (x > 0))", DB);
    await sql("CREATE TABLE ck_b (x INT CHECK (x < 0))", DB);
    try {
      const { stdout } = await ro("describe", "ck_a");
      expect(stdout).toContain("checks[1]{name,clause}:");
      expect(stdout).toContain("> 0");
      expect(stdout).not.toContain("< 0");
    } finally {
      await sql("DROP TABLE ck_a, ck_b", DB);
    }
  });

  it("describe suggests close names for a missing table", async () => {
    const { stdout, exitCode } = await ro("describe", "order");
    expect(exitCode).toBe(1);
    expect(stdout).toContain("did you mean: orders");
  });

  it("describe takes several tables and reports a missing one inline", async () => {
    const { stdout, exitCode } = await ro("describe", "orders", `${DB}.customers`, "order");
    expect(exitCode).toBe(0);
    expect(stdout).toContain(`name: ${DB}.orders`);
    expect(stdout).toContain(`name: ${DB}.customers`);
    expect(stdout).toContain(`  - name: ${DB}.order\n    status: not found\n    hint: "did you mean: orders, order_seq"`);
  });

  it("find matches table and column names case-insensitively and literally", async () => {
    const found = await ro("find", "GATING");
    expect(found.stdout).toContain(`tables[1]{database,name,kind,rows_est}:\n  ${FIND_DB},voucherProviderReasonGatings,table,0`);
    expect(found.stdout).toContain(`columns[1]{table,name,type}:\n  ${FIND_DB}.voucherProviderReasonGatings,Gating_Rule,varchar(10)`);
    expect((await ro("find", "%")).stdout).toContain(`columns[1]{table,name,type}:\n  ${FIND_DB}.voucherProviderReasonGatings,pct%x,int(11)`);
    expect((await ro("find", "name", "-d", DB)).stdout).toContain(`columns[1]{table,name,type}:\n  ${DB}.customers,name,varchar(40)`);
    const none = await ro("find", "gating", "-d", DB);
    expect(none.exitCode).toBe(0);
    expect(none.stdout).toContain("matches: none - no table or column name contains 'gating' in");
  });
});

describe("reads the guard used to refuse, and raw text", () => {
  beforeAll(async () => {
    await sql("CREATE TABLE timings (id INT PRIMARY KEY, sleep INT, benchmark VARCHAR(10), flag BIT(1))", DB);
    await sql("INSERT INTO timings VALUES (1, 8, 'fast', b'1'), (2, 6, 'slow', b'0')", DB);
    await sql("INSERT INTO customers VALUES (3, 'O''Brien')", DB);
  });
  afterAll(async () => {
    await sql("DELETE FROM customers WHERE id = 3", DB);
  });

  it("allows columns named like functions, optimizer hints (plain comments) and CHECKSUM TABLE", async () => {
    expect((await ro("query", "SELECT id, sleep, benchmark, flag FROM timings ORDER BY id")).stdout).toContain("result[2]{id,sleep,benchmark,flag}:\n  1,8,fast,1\n  2,6,slow,0");
    expect((await ro("query", "SELECT /*+ INDEX(c by_name) MAX_EXECUTION_TIME(1000) */ name FROM customers c WHERE name = 'Ada'")).stdout).toContain("result[1]{name}:\n  Ada");
    expect((await ro("query", "CHECKSUM TABLE customers, orders")).stdout).toMatch(/result\[2\]\{Table,Checksum\}:\n {2}axi_it_ro\.customers,\d+/);
  });

  it("explains how to write a quote instead of a misleading error", async () => {
    const { stdout, exitCode } = await ro("query", "SELECT id FROM customers WHERE name = 'O\\'Brien'");
    expect(exitCode).toBe(2);
    expect(stdout).toContain("double the quote instead");
    expect((await ro("query", "SELECT id FROM customers WHERE name = 'O''Brien'")).stdout).toContain("result[1]{id}:\n  3");
  });

  it("refuses EXPLAIN of a write with a pointer to the SELECT", async () => {
    const { stdout, exitCode } = await ro("query", "EXPLAIN UPDATE orders SET total = 0 WHERE id = 1");
    expect(exitCode).toBe(2);
    expect(stdout).toContain("EXPLAIN UPDATE needs a write session");
  });

  it("prints DDL, JSON plans and InnoDB status untruncated between fences", async () => {
    const ddl = await ro("query", "SHOW CREATE TABLE orders");
    expect(ddl.stdout).toMatch(/^Table: orders\ncreate_table:\n---\nCREATE TABLE `orders` \(\n/);
    expect(ddl.stdout).toContain("FOREIGN KEY (`customer_id`) REFERENCES `customers` (`id`)");
    expect(ddl.stdout).not.toContain("--full");
    const json = await ro("query", "EXPLAIN FORMAT=JSON SELECT * FROM orders WHERE id = 1");
    expect(json.stdout).toMatch(/^explain:\n---\n\{\n {2}"query_block"/);
    expect((await ro("query", "SHOW ENGINE INNODB STATUS")).stdout).toMatch(/status:\n---\n[\s\S]*TRANSACTIONS/);
  });

  it("explain --analyze runs the query read-only and stops at --timeout", async () => {
    const analyzed = await ro("explain", "--analyze", "SELECT COUNT(*) FROM orders o JOIN customers c ON c.id = o.customer_id");
    expect(analyzed.stdout).toMatch(/\{id,select_type,table,type,possible_keys,key,key_len,ref,rows,r_rows,filtered,r_filtered,Extra\}:/);
    expect((await ro("explain", "--analyze", "--format", "json", "SELECT COUNT(*) FROM orders")).stdout).toMatch(/^plan:\n---\n\{\n[\s\S]*"r_loops"/);
    const slow = await ro("explain", "--analyze", "--timeout", "1", "SELECT SUM(a.n + b.n + c.n) FROM seq a, seq b, seq c");
    expect(slow.exitCode).toBe(1);
    expect(slow.stdout).toContain("code: TIMEOUT");
    expect((await ro("explain", "SELECT * FROM orders WHERE id = 1")).stdout).toMatch(/,PRIMARY,4,const,1,/);
  });

  it("never prints credential hashes", async () => {
    const users = await ro("query", "SELECT User, authentication_string FROM mysql.user WHERE User = 'axi_it_reader'");
    expect(users.stdout).toContain("result[1]{User,authentication_string}:\n  axi_it_reader,<redacted>");
    const create = await ro("query", "SHOW CREATE USER axi_it_reader");
    expect(create.stdout).toContain("IDENTIFIED BY PASSWORD '<redacted>'");
    expect(create.stdout).not.toMatch(/\*[0-9A-F]{40}/);
    const grants = await ro("query", "SHOW GRANTS FOR axi_it_reader");
    expect(grants.stdout).not.toMatch(/\*[0-9A-F]{40}/);
    const priv = await ro("query", "SELECT Priv FROM mysql.global_priv WHERE User = 'axi_it_reader'");
    expect(priv.exitCode, priv.stdout).toBe(0);
    expect(priv.stdout).not.toMatch(/\*[0-9A-F]{40}/);
  });

  it("describe shows generated columns, collation drift, FK rules, checks and triggers", async () => {
    await sql(
      `CREATE TABLE ledger (id INT PRIMARY KEY, customer_id INT, amount DECIMAL(10,2), doubled DECIMAL(10,2) AS (amount * 2) VIRTUAL,
         code VARCHAR(10) COLLATE utf8mb4_bin, CONSTRAINT chk_amount CHECK (amount >= 0),
         CONSTRAINT fk_ledger_customer FOREIGN KEY (customer_id) REFERENCES customers (id) ON DELETE SET NULL ON UPDATE CASCADE)`,
      DB,
    );
    await sql("CREATE TRIGGER ledger_guard BEFORE INSERT ON ledger FOR EACH ROW SET NEW.code = UPPER(NEW.code)", DB);
    const { stdout } = await ro("describe", "ledger");
    expect(stdout).toContain("columns[5]{name,type,nullable,key,default,extra,generated,collation}:");
    expect(stdout).toContain("doubled,\"decimal(10,2)\",true,null,null,VIRTUAL GENERATED,`amount` * 2,null");
    expect(stdout).toContain("code,varchar(10),true,null,null,null,null,utf8mb4_bin");
    expect(stdout).toContain("fk_ledger_customer,customer_id,customers(id),SET NULL,CASCADE");
    expect(stdout).toContain("checks[1]{name,clause}:\n  chk_amount,");
    expect(stdout).toContain("triggers[1]{name,timing,event}:\n  ledger_guard,BEFORE,INSERT");
    await sql("DROP TABLE ledger", DB);
  });
});

describe("rows and values", () => {
  it("sample keeps numbers exact and shrinks blobs and long text", async () => {
    const { stdout } = await ro("sample", "kinds");
    expect(stdout).toContain("result[2]{id,n,huge,exact,price,dt,d,j,b,small,long_text,uni}:");
    expect(stdout).toContain(
      `1,-42,"18446744073709551615","12345678901234567890.1234567890",9.9,"2026-01-02 03:04:05",2026-01-02,"{\\"k\\":1}",<blob 100 bytes>,0x01020304,${"e".repeat(200)}... (+100 chars; --full),日本🙂`,
    );
    expect(stdout).toContain("2,null,null,null,null,null,null,null,null,null,null,null");
    expect((await ro("sample", "kinds", "--full")).stdout).toContain(`,${"e".repeat(300)},`);
  });

  it("query caps rows, stops reading and says so", async () => {
    const started = Date.now();
    const { stdout } = await ro("query", "SELECT a.n FROM seq a, seq b", "--limit", "1000");
    expect(Date.now() - started).toBeLessThan(10_000);
    expect(stdout).toContain("rows: 1000 shown - more rows exist (limit 1000)");
    expect(stdout).toContain("Add WHERE or LIMIT to the query");
    const all = await ro("query", "SELECT n FROM seq WHERE n <= 72");
    expect(all.stdout).toContain("rows: 50 of 72 shown");
    expect(all.stdout).toContain("Run `mariadb-axi query 'SELECT n FROM seq WHERE n <= 72' --limit 72` to see all rows");
    expect(shell(hinted(all.stdout, "to see all rows")).stdout).toContain("result[72]{n}:");
    const many = await ro("query", "SELECT a.n FROM seq a, seq b");
    expect(many.stdout).toContain("rows: 50 of more than 1000 shown");
    expect(many.stdout).toContain("aggregate (COUNT; GROUP BY; GROUP_CONCAT)");
    expect(Date.now() - started).toBeLessThan(20_000);
    const over = await ro("query", "SELECT 1", "--limit", "1001");
    expect(over.exitCode).toBe(2);
  });

  it("hints keep -p and -d and run as given", async () => {
    const saved = { url: process.env["MARIADB_AXI_URL"], dir: process.env["MARIADB_AXI_CONFIG_DIR"] };
    // Without the env URL a follow-up that dropped -p or -d would fail.
    delete process.env["MARIADB_AXI_URL"];
    process.env["MARIADB_AXI_CONFIG_DIR"] = mkdtempSync(join(tmpdir(), "mariadb-axi-it-"));
    const profiles = { it: { host: "127.0.0.1", port: serverPort(), user: NOPW_USER, password: false } };
    writeFileSync(join(process.env["MARIADB_AXI_CONFIG_DIR"], "config.json"), JSON.stringify({ profiles }));
    try {
      const cut = await ro("query", "SELECT n, CURRENT_USER() AS u, 'it''s' AS q FROM seq WHERE n <= 60", "-p", "it", "-d", DB);
      expect(cut.stdout).toContain("rows: 50 of 60 shown");
      const all = shell(hinted(cut.stdout, "to see all rows"));
      expect(all.exitCode, all.stdout).toBe(0);
      expect(all.stdout).toContain("result[60]{n,u,q}:");
      expect(all.stdout).toContain(`${NOPW_USER}@%`);
      const tables = await ro("tables", "-p", "it", "-d", DB);
      const described = shell(hinted(tables.stdout, "for columns; indexes and foreign keys").replace("<table>", "orders"));
      expect(described.stdout).toContain(`name: ${DB}.orders`);
    } finally {
      process.env["MARIADB_AXI_URL"] = saved.url;
      process.env["MARIADB_AXI_CONFIG_DIR"] = saved.dir;
    }
  });

  it("query handles CTEs, VALUES, SHOW, duplicate names and empty results", async () => {
    const cte = await ro("query", "WITH s AS (SELECT customer_id, SUM(total) AS spent FROM orders GROUP BY customer_id) SELECT * FROM s ORDER BY customer_id;");
    expect(cte.stdout).toContain("result[2]{customer_id,spent}:\n  1,24.9\n  2,3.5");
    expect((await ro("query", "VALUES (1), (2)")).stdout).toMatch(/^result\[2\]/);
    expect((await ro("query", "TABLE customers")).exitCode).toBe(2);
    expect((await ro("query", "SHOW CREATE TABLE customers")).stdout).toContain("CREATE TABLE");
    expect((await ro("query", "SELECT 1 AS a, 2 AS a")).stdout).toContain("result[1]{a,a_2}:\n  1,2");
    expect((await ro("query", "SELECT * FROM customers WHERE id < 0")).stdout).toContain("rows: 0\ncolumns: id; name");
    expect((await ro("query", "SELECT * FROM customers WHERE id < 0")).stdout).toContain("columns: id; name");
  });

  it("query reads SQL from --file and from stdin", async () => {
    const file = join(mkdtempSync(join(tmpdir(), "mariadb-axi-it-")), "q.sql");
    writeFileSync(file, "-- report\nSELECT name FROM customers ORDER BY id\n");
    expect((await ro("query", "--file", file)).stdout).toContain("result[2]{name}:\n  Ada\n  Linus");
    const piped = spawnCli("ro", ["query", "-"], "SELECT COUNT(*) AS n FROM orders");
    expect(piped.exitCode).toBe(0);
    expect(piped.stdout).toContain("result[1]{n}:\n  3");
    const heredoc = spawnCli("ro", ["query", "--file", "-"], "SELECT name FROM customers WHERE name = 'Ada'");
    expect(heredoc.stdout).toContain("result[1]{name}:\n  Ada");
  });

  it("runs bare SQL from the real command line as query", () => {
    const bare = spawnCli("ro", ["SELECT COUNT(*) AS n FROM orders;"]);
    expect(bare.exitCode).toBe(0);
    expect(bare.stdout).toContain("result[1]{n}:\n  3");
    const write = spawnCli("rw", ["DELETE FROM orders"]);
    expect(write.exitCode).toBe(2);
    expect(write.stdout).toContain("mariadb-rw-axi exec");
  });

  it("query maps server errors", async () => {
    const syntax = await ro("query", "SELECT FROM WHERE");
    expect(syntax.exitCode).toBe(1);
    expect(syntax.stdout).toContain("code: SQL_ERROR");
    expect((await ro("query", "SELECT * FROM nowhere")).stdout).toContain("code: NOT_FOUND");
  });

  it("--timeout stops a slow query on the server", async () => {
    const started = Date.now();
    const { stdout, exitCode } = await ro("query", "SELECT SUM(a.n + b.n + c.n) FROM seq a, seq b, seq c", "--timeout", "1");
    expect(exitCode).toBe(1);
    expect(stdout).toContain("code: TIMEOUT");
    expect(stdout).toContain('Check the plan with `mariadb-axi explain "<select>"` and narrow');
    expect(Date.now() - started).toBeLessThan(10_000);
  });

  it("explain prints a traditional or a JSON plan and query refuses ANALYZE", async () => {
    expect((await ro("explain", "SELECT * FROM orders WHERE customer_id = 1")).stdout).toMatch(/^result\[1\]\{id,select_type,table,type,possible_keys,key,key_len,ref,rows,Extra\}:/);
    expect((await ro("explain", "--format", "json", "SELECT * FROM orders WHERE id = 1")).stdout).toMatch(/^plan:\n---\n\{\n {2}"query_block"/);
    expect((await ro("explain", "SHOW TABLES")).exitCode).toBe(2);
    const analyze = await ro("query", "ANALYZE SELECT * FROM orders");
    expect(analyze.stdout).toContain("code: READ_ONLY");
    expect(analyze.stdout).toContain("explain --analyze");
  });
});

describe("nothing gets written", () => {
  let before: Awaited<ReturnType<typeof snapshot>>;
  beforeAll(async () => {
    before = await snapshot();
  });

  it.each([
    ["INSERT INTO customers VALUES (3, 'c')"],
    ["UPDATE customers SET name = 'x'"],
    ["DELETE FROM orders"],
    ["REPLACE INTO customers VALUES (1, 'x')"],
    ["DROP TABLE orders"],
    ["TRUNCATE orders"],
    ["CREATE TABLE extra (a INT)"],
    ["ALTER TABLE orders ADD COLUMN x INT"],
    ["RENAME TABLE orders TO gone"],
    ["CALL wipe()"],
    ["DO bump()"],
    ["SET GLOBAL max_connections = 1"],
    ["SET SESSION tx_read_only = OFF"],
    ["SET STATEMENT tx_read_only=0 FOR DELETE FROM orders"],
    ["SET STATEMENT max_statement_time=0 FOR SELECT 1"],
    ["BACKUP STAGE START"],
    ["BACKUP LOCK orders"],
    ["ANALYZE TABLE orders"],
    ["ANALYZE SELECT bump()"],
    ["LOCK TABLES orders WRITE"],
    ["FLUSH TABLES"],
    ["GRANT ALL ON *.* TO axi_it_reader"],
    ["SELECT 1; DELETE FROM orders"],
    ["SELECT 1 /*!, (SELECT 1) */; DELETE FROM orders"],
    ["SELECT 1 /*! ; DELETE FROM orders */"],
    ["SELECT id FROM orders /*M! INTO OUTFILE '/tmp/axi_it_m.csv' */"],
    ["SELECT 1 /*M!100000 ; DELETE FROM orders */"],
    ["WITH x AS (SELECT 1) DELETE FROM orders"],
    ["SELECT * FROM orders FOR UPDATE"],
    ["SELECT * FROM orders FOR SHARE"],
    ["SELECT * FROM orders LOCK IN SHARE MODE"],
    ["SELECT * FROM orders INTO OUTFILE '/tmp/axi_it_orders.csv'"],
    ["SELECT 1 INTO @x"],
    ["SELECT SLEEP(5)"],
    ["SELECT BENCHMARK(1000000000, MD5('x'))"],
    ["SELECT GET_LOCK('axi_it', 0)"],
    ["SELECT LOAD_FILE('/etc/passwd')"],
    ["SELECT `sleep`(5)"],
    ["SELECT NEXTVAL(order_seq)"],
    ["SELECT NEXT VALUE FOR order_seq"],
    ["SELECT SETVAL(order_seq, 100)"],
    ["SELECT MASTER_GTID_WAIT('0-1-1', 1)"],
    ["SELECT 'a\\' ; DELETE FROM orders; -- '"],
    ["HANDLER orders OPEN"],
  ])("refuses %s before connecting", async (statement) => {
    const { stdout, exitCode } = await ro("query", statement);
    expect(exitCode, stdout).toBe(2);
    expect(stdout).toContain("code: READ_ONLY");
    expect(stdout).toContain("read-only guard");
  });

  it("optimizer hints are plain comments: SET_VAR changes nothing", async () => {
    const { stdout, exitCode } = await ro("query", "SELECT /*+ SET_VAR(group_concat_max_len = 4096) */ @@group_concat_max_len AS gc");
    expect(exitCode, stdout).toBe(0);
    expect(stdout).not.toContain("4096");
  });

  it("LASTVAL and PREVIOUS VALUE FOR read a sequence without advancing it", async () => {
    const before = await scalar("SELECT next_not_cached_value FROM order_seq", DB);
    expect((await ro("query", "SELECT LASTVAL(order_seq) AS l, PREVIOUS VALUE FOR order_seq AS p")).stdout).toContain("result[1]{l,p}:\n  null,null");
    expect(await scalar("SELECT next_not_cached_value FROM order_seq", DB)).toBe(before);
  });

  it("a writing stored function is stopped by the read-only session", async () => {
    const { stdout, exitCode } = await ro("query", "SELECT bump()");
    expect(exitCode).toBe(2);
    expect(stdout).toContain("READ ONLY transaction");
  });

  it("the data is untouched", async () => {
    expect(await snapshot()).toEqual(before);
  });
});

describe("under a server running NO_BACKSLASH_ESCAPES", () => {
  let mode: unknown;
  beforeAll(async () => {
    mode = await scalar("SELECT @@GLOBAL.sql_mode");
    await sql("SET GLOBAL sql_mode = CONCAT(@@GLOBAL.sql_mode, ',NO_BACKSLASH_ESCAPES')");
  });
  afterAll(async () => {
    await sql("SET GLOBAL sql_mode = ?", undefined, [mode]);
  });

  it("the backslash trick is still refused and the read session lexes backslashes as escapes", async () => {
    expect((await ro("query", "SELECT 'a\\' ; DELETE FROM orders; -- '")).stdout).toContain("code: READ_ONLY");
    // The read session drops NO_BACKSLASH_ESCAPES: `\d` is an escape, `\\` a backslash.
    expect((await ro("query", "SELECT 'C:\\dir' AS p")).stdout).toContain("result[1]{p}:\n  \"C:dir\"");
    expect((await ro("query", "SELECT 'C:\\\\dir' AS p")).stdout).toContain("result[1]{p}:\n  \"C:\\\\dir\"");
    expect(await scalar("SELECT COUNT(*) FROM orders", DB)).toBe(3);
  });
});

/** Runs `fn` with the server's global sql_mode set to `mode`; every CLI call opens a new connection that picks it up. */
function underSqlMode(mode: string, fn: () => void): void {
  let saved: unknown;
  beforeAll(async () => {
    saved = await scalar("SELECT @@GLOBAL.sql_mode");
    await sql(`SET GLOBAL sql_mode = '${mode}'`);
  });
  afterAll(async () => {
    await sql("SET GLOBAL sql_mode = ?", undefined, [saved]);
  });
  fn();
}

describe("under a server running sql_mode ORACLE", () => {
  underSqlMode("ORACLE", () => {
    it("refuses the ANSI_QUOTES trick and seq.nextval, and reads ANSI identifiers", async () => {
      const trick = await ro("query", "SELECT 1 AS \"\\\", '\\' -- ', SLEEP(1)\n# \"");
      expect(trick.exitCode, trick.stdout).toBe(2);
      const before = await scalar("SELECT next_not_cached_value FROM order_seq", DB);
      const nextval = await ro("query", "SELECT order_seq.nextval FROM dual");
      expect(nextval.exitCode).toBe(2);
      expect(nextval.stdout).toContain("NEXTVAL advances a sequence");
      expect(await scalar("SELECT next_not_cached_value FROM order_seq", DB)).toBe(before);
      const ansi = await ro("query", 'SELECT 1 AS "a b"');
      expect(ansi.exitCode, ansi.stdout).toBe(0);
      expect(ansi.stdout).toContain("result[1]{");
    });
  });
});

describe("under a server running sql_mode MSSQL", () => {
  underSqlMode("MSSQL", () => {
    it("refuses INTO OUTFILE behind a bracket identifier and reads bracket identifiers", async () => {
      const trick = await ro("query", "SELECT 1 AS [a'] INTO OUTFILE '/tmp/axi_ms.csv' -- '");
      expect(trick.exitCode, trick.stdout).toBe(2);
      expect(fileInContainer("/tmp/axi_ms.csv")).toBe(false);
      // Read sessions drop MSSQL from sql_mode, so the server no longer knows [..]; the guard lets it through.
      const brackets = await ro("query", "SELECT 1 AS [x y]");
      expect(brackets.exitCode, brackets.stdout).not.toBe(2);
      expect(brackets.stdout).not.toContain("read-only guard");
    });
  });
});

describe("under a server running sql_mode MSSQL,NO_BACKSLASH_ESCAPES", () => {
  underSqlMode("MSSQL,NO_BACKSLASH_ESCAPES", () => {
    it("read sessions run without the flags that change lexing", async () => {
      const { stdout, exitCode } = await ro("query", "SELECT @@SESSION.sql_mode AS m");
      expect(exitCode, stdout).toBe(0);
      for (const flag of ["ANSI_QUOTES", "NO_BACKSLASH_ESCAPES", "MSSQL", "ORACLE", "POSTGRESQL", "MAXDB", "DB2", "ANSI,"]) expect(stdout).not.toContain(flag);
    });

    it.each([
      `SELECT 1 AS "\\", 2 AS [\\"], SLEEP(5) -- "`,
      `SELECT '\\' AS [\\'], SLEEP(5) -- '`,
    ])("%s is refused or returns without sleeping", async (statement) => {
      const started = Date.now();
      // Refused by the guard, or read by the server in default mode, where SLEEP sits inside a string.
      const { stdout } = await ro("query", statement);
      expect(Date.now() - started, stdout).toBeLessThan(4000);
    });
  });
});

describe("lexing like the server, default sql_mode", () => {
  it.each([
    ["SELECT * FROM orders --\x7f /*\nINTO OUTFILE '/tmp/axi_del.csv' -- */", "/tmp/axi_del.csv"],
    ["SELECT 1 AS \u00a0 FROM orders HAVING 1 --\u00a0 INTO OUTFILE '/tmp/axi_nbsp.csv'", "/tmp/axi_nbsp.csv"],
    ["SELECT id FROM orders WHERE id = 1.lock in share mode", undefined],
    ["SELECT id FROM orders WHERE id = 1e0for update", undefined],
    ["SELECT WSREP_SYNC_WAIT_UPTO_GTID('0-1-1', 1)", undefined],
  ])("the guard refuses %j", async (statement, file) => {
    const { stdout, exitCode } = await ro("query", statement);
    expect(exitCode, stdout).toBe(2);
    expect(stdout).toContain("read-only guard");
    if (file) expect(fileInContainer(file)).toBe(false);
  });

  it("reads a digit-led alias and passes SHOW ANALYZE FOR to the server", async () => {
    // The server reads `1into` as one identifier, like the guard: a column alias here.
    const alias = await ro("query", "SELECT 7 AS 1into");
    expect(alias.exitCode, alias.stdout).toBe(0);
    expect(alias.stdout).toContain("result[1]{");
    const show = await ro("query", "SHOW ANALYZE FOR 999999");
    expect(show.exitCode, show.stdout).not.toBe(2);
    expect(show.stdout).not.toContain("read-only guard");
  });
});

describe("accounts and connections", () => {
  it("doctor verifies the read-only session and warns about write grants", async () => {
    const { stdout } = await ro("doctor");
    expect(stdout).toContain("read_only_session: verified");
    expect(stdout).toMatch(/^warning: these credentials can write/);
  });

  it("a SELECT-only account sees only its grants and gets no warning", async () => {
    const url = rootUrl(DB).replace(/\/\/root:[^@]+@/, `//${RO_USER}:reader-pw@`);
    process.env["MARIADB_AXI_URL"] = url;
    try {
      const doctor = await ro("doctor");
      expect(doctor.stdout).not.toContain("warning");
      expect(doctor.stdout).toContain("grants: read-only - ");
      const dbs = await ro("databases");
      expect(dbs.stdout).toContain("databases[1]{name,tables,size}:");
      expect((await ro("query", "SELECT COUNT(*) AS n FROM customers")).stdout).toContain("result[1]{n}:\n  2");
    } finally {
      process.env["MARIADB_AXI_URL"] = rootUrl(DB);
    }
  });

  it("doctor warns that EXECUTE can run definer-rights routines", async () => {
    await sql("DROP USER IF EXISTS axi_it_exec");
    await sql("CREATE USER axi_it_exec IDENTIFIED BY 'exec-pw'");
    await sql(`GRANT SELECT, EXECUTE ON ${DB}.* TO axi_it_exec`);
    process.env["MARIADB_AXI_URL"] = rootUrl(DB).replace(/\/\/root:[^@]+@/, "//axi_it_exec:exec-pw@");
    try {
      const { stdout } = await ro("doctor");
      expect(stdout).toMatch(/^warning: these credentials can write/);
      expect(stdout).toContain("grants: write-capable - EXECUTE");
      expect(stdout).toContain("EXECUTE runs stored routines with their definer's rights");
    } finally {
      process.env["MARIADB_AXI_URL"] = rootUrl(DB);
      await sql("DROP USER axi_it_exec");
    }
  });

  it("logs in to a profile, uses it without the env URL and logs out", async () => {
    const url = process.env["MARIADB_AXI_URL"];
    delete process.env["MARIADB_AXI_URL"];
    try {
      const port = String(serverPort());
      const login = await ro("auth", "login", "--profile", "it", "--user", NOPW_USER, "--port", port, "-d", DB, "--no-password");
      expect(login.exitCode, login.stdout).toBe(0);
      expect(login.stdout).toContain(`target: "${NOPW_USER}@127.0.0.1:${port}/${DB}"`);
      expect((await ro("auth", "status")).stdout).toContain("it,");
      expect((await ro("query", "SELECT CURRENT_USER() AS u")).stdout).toContain(`${NOPW_USER}@%`);
      expect((await ro("--profile", "it", "tables")).stdout).toContain("customers,table");
      expect((await ro("-p", "it", "-d", DB, "SELECT COUNT(*) AS n FROM orders")).stdout).toContain("result[1]{n}:\n  3");
      const failed = await ro("auth", "login", "--profile", "broken", "--user", "axi_it_nobody", "--port", port, "--no-password");
      expect(failed.stdout).toContain("code: AUTH_REQUIRED");
      expect((await ro("auth", "status")).stdout).not.toContain("broken");
      expect((await ro("auth", "logout")).stdout).toContain("status: removed");
    } finally {
      process.env["MARIADB_AXI_URL"] = url;
    }
  });

  it("maps connection failures without echoing the password", async () => {
    process.env["MARIADB_AXI_URL"] = rootUrl(DB).replace(/:[^:@/]+@/, ":wrong-secret@");
    try {
      const denied = await ro("tables");
      expect(denied.stdout).toContain("code: AUTH_REQUIRED");
      expect(denied.stdout).not.toContain("wrong-secret");

      const free = createServer();
      await new Promise<void>((resolve) => free.listen(0, "127.0.0.1", resolve));
      const port = (free.address() as { port: number }).port;
      await new Promise((resolve) => free.close(resolve));
      process.env["MARIADB_AXI_URL"] = `mariadb://root:pw@127.0.0.1:${port}/${DB}`;
      expect((await ro("tables")).stdout).toContain("code: NETWORK");

      process.env["MARIADB_AXI_URL"] = rootUrl("axi_it_nowhere");
      expect((await ro("query", "SELECT 1")).stdout).toContain("code: NOT_FOUND");
    } finally {
      process.env["MARIADB_AXI_URL"] = rootUrl(DB);
    }
  });
});
