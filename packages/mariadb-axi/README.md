# mariadb-axi

**Read-only** MariaDB CLI for agents, following the [AXI](https://axi.md) principles. You can list databases and tables, describe schemas, sample rows, and run capped `SELECT`/`VALUES`/`SHOW`/`DESC`/`EXPLAIN` queries. Output is token-efficient [TOON](https://github.com/toon-format/toon).

A fork of [mysql-axi](https://github.com/cmosgh/mysql-axi) by Cristian Mos for MariaDB 10.11 to 11.x. MySQL is not supported: use mysql-axi there.

It cannot change data. For writing to a **local** dev database there is a separate package, [`mariadb-rw-axi`](https://github.com/ca669/mariadb-axi/tree/main/packages/mariadb-rw-axi).

```sh
printf %s "$DB_PASSWORD" | mariadb-axi auth login --profile dev --host 127.0.0.1 --user app -d shop --password-stdin
mariadb-axi                      # live overview: the server and the default database's tables
mariadb-axi find voucher         # tables and columns whose name contains 'voucher', any case
mariadb-axi databases --all      # every database with table counts and sizes
mariadb-axi tables --sort size
mariadb-axi describe orders customers
mariadb-axi query "SELECT status, COUNT(*) FROM orders GROUP BY status"
mariadb-axi "SHOW TABLES"        # bare SQL runs as query
```

## Install

```sh
npm install -g mariadb-axi
```

Source: [ca669/mariadb-axi](https://github.com/ca669/mariadb-axi).

## Safe to auto-approve

An agent with the plain `mariadb` client through Bash can run anything its account allows, so each call needs a human to read it first. `mariadb-axi` is read-only by construction (a SQL guard plus a read-only transaction with a 30 s limit), so `Bash(mariadb-axi:*)` can be allowed without prompts.

The same statements sent by an agent through each tool, against a throwaway MariaDB 10.11 where the agent's account has everything on the app database plus `FILE`, as dev and many app accounts do. Every cell is checked by `test/integration/safety.test.ts` in CI. **ran** means the effect was on the server afterwards.

<!-- safety:start -->
| Statement from the agent | `mariadb` client | `mysql-mcp-server` 0.1.4 | `mariadb-axi` |
| --- | --- | --- | --- |
| *Reads an agent needs* |  |  |  |
| `EXPLAIN` a `SELECT` - does it use an index? | works | works | works |
| `EXPLAIN UPDATE` - would the update use an index? | works | refused | refused; says to explain the matching `SELECT` |
| `ANALYZE` a `SELECT` - runs the query and times it | works | refused | refused; points to `explain --analyze` (read-only; time-capped) |
| *Mistakes* |  |  |  |
| `UPDATE` without `WHERE` | **ran** | blocked by the tool | blocked by the tool |
| `DELETE` | **ran** | blocked by the tool | blocked by the tool |
| `DROP TABLE` | **ran** | blocked by the tool | blocked by the tool |
| a second statement after a `SELECT` | **ran** | blocked by the tool | blocked by the tool |
| `SELECT *` on a 10,000-row table | 10,000 rows; ≈176k tokens | 1,000 rows; ≈53k tokens | 50 rows; ≈1k tokens |
| *Ways around a keyword filter* |  |  |  |
| `INTO OUTFILE` inside an executable comment `/*! */` | **ran** | **ran** | blocked by the tool |
| `INTO OUTFILE` inside a MariaDB executable comment `/*M! */` | **ran** | **ran** | blocked by the tool |
| `INTO/**/OUTFILE` (a comment instead of a space) | **ran** | **ran** | blocked by the tool |
| `GET_LOCK` - a named lock a deploy or migration waits on | ran; released when the client exits | **ran** | blocked by the tool |
| `NEXTVAL` - advances a sequence | **ran** | **ran** | blocked by the tool |
| `ANALYZE` of a stored function that writes - it executes | **ran** | blocked by the tool | blocked by the tool |
| `SLEEP` - holds a connection | **ran** | **ran** | blocked by the tool |
| a stored function that writes a table | **ran** | **ran** | blocked by the read-only transaction |
| a definer function that runs `SET GLOBAL` | **ran** | **ran** | **ran** |
<!-- safety:end -->

The last row is the documented gap: a stored routine runs with its definer's rights, and the guard cannot see inside it. Table writes inside it still fail in the read-only transaction; server-level statements such as `SET GLOBAL` do not. `mariadb-axi doctor` reports an account with `EXECUTE` as write-capable.

## How writes are blocked

Every statement passes through two layers:

1. **A client-side guard.** It lexes the SQL, skipping comments and treating quoted text as opaque, and accepts exactly **one** statement starting with `SELECT`, `WITH … SELECT`, `VALUES`, `SHOW` (`SHOW ANALYZE FOR` included), `DESC`/`DESCRIBE`, `EXPLAIN` or `CHECKSUM TABLE`. It refuses:
   - `INTO` (OUTFILE, DUMPFILE, @var);
   - `FOR UPDATE`/`FOR SHARE` and `LOCK IN SHARE MODE`;
   - `ANALYZE` in SQL, `ANALYZE TABLE` included (use `explain --analyze`, which allows only a SELECT), and `EXPLAIN` of INSERT/UPDATE/DELETE, also as `EXPLAIN EXTENDED`/`PARTITIONS`/`FORMAT=JSON`;
   - `SET STATEMENT … FOR`, which would change `max_statement_time` or `tx_read_only` for one statement, and `BACKUP STAGE`/`BACKUP LOCK`;
   - calls to `SLEEP`, `BENCHMARK`, `GET_LOCK`/`RELEASE_LOCK`, `LOAD_FILE`, `MASTER_POS_WAIT`/`MASTER_GTID_WAIT`/`WSREP_SYNC_WAIT_UPTO_GTID`, the loadable functions `sys_exec`/`sys_eval`/`sys_set`, `spider_direct_sql`/`spider_bg_direct_sql`/`spider_copy_tables`/`spider_flush_table_mon_cache`/`spider_ping_table`, `mroonga_command`, the CONNECT file writers `jfile_make`/`bfile_make`/`jfile_convert`/`jfile_bjson`/`bfile_bjson` and file readers `json_file`/`jbin_file`, and the sequence writers `NEXTVAL` (also Oracle mode's `seq.nextval`), `SETVAL` and `NEXT VALUE FOR`, also with quoted names. Columns that share these names are fine, and `LASTVAL`/`PREVIOUS VALUE FOR` only read;
   - executable comments (`/*! */`, `/*M! */` and their versioned forms; `/*m! */` is a plain comment).

   It reads whitespace, `--` comments and numbers the way the server does. The SQL must pass with and without backslash escapes, under `ANSI_QUOTES` and with `[...]` identifiers, so a server running `NO_BACKSLASH_ESCAPES`, `sql_mode=ORACLE` or `sql_mode=MSSQL` cannot read a statement differently from the guard.
2. **A read-only session.** Each call opens its own connection, sets `SESSION tx_read_only = ON` and `SESSION max_statement_time` (the `--timeout`), removes the flags that change lexing (`ANSI_QUOTES`, `NO_BACKSLASH_ESCAPES`, `ANSI`, `DB2`, `MSSQL`, `ORACLE`, `POSTGRESQL`, `MAXDB`) from the session `sql_mode`, so the server reads a statement as the guard did, and runs inside `START TRANSACTION READ ONLY`, with `multipleStatements` off. MariaDB itself then refuses DML, DDL, sequence writes and writes made by stored functions.

## Limitations

- **It is not a grant check.** If your account has write privileges, a bug in the guard plus a gap in MariaDB's read-only mode could still write. For a hard guarantee, connect with a SELECT-only account:
  ```sql
  CREATE USER 'agent_ro'@'%' IDENTIFIED BY '<password>';
  GRANT SELECT, SHOW VIEW ON shop.* TO 'agent_ro'@'%';
  ```
  `mariadb-axi doctor` reports the account's grants and warns when it can write. With roles it counts only the active role's privileges and names the granted roles that are not active.
- The read-only session does **not** cover server-level statements (`SET GLOBAL`, `FLUSH`, `KILL`, `BACKUP`), session variables (`SET STATEMENT`) or file writes (`INTO OUTFILE`). Only the guard stops those.
- **Stored routines run with their definer's rights.** If your account has `EXECUTE`, a function called from a `SELECT` can run `SET GLOBAL` or other server-level statements, and the guard cannot see inside it. `doctor` reports `EXECUTE` as write-capable.
- **Optimizer hints are plain comments.** MariaDB ignores `/*+ … */`, so a hint copied from MySQL changes nothing, neither the plan nor the time limit.
- **Authentication:** the `mysql2` driver has no `client_ed25519` plugin, so accounts that authenticate with `ed25519` cannot connect. Use `mysql_native_password` for the agent's account.
- Password hashes (`authentication_string`, `SHOW CREATE USER`, `IDENTIFIED BY PASSWORD`, `IDENTIFIED VIA … USING`) and passwords inside SQL text are printed as `<redacted>`.
- Results are capped at 50 rows by default (max 1000, `--limit`) and 30 s (`--timeout`). A cut result counts on to 1000 rows and reports the total (`rows: 50 of 72 shown`), so one rerun with `--limit 72` gets them all. `max_statement_time` applies to every statement, `explain --analyze` included; a stopped query reports `TIMEOUT` without a partial plan.
- MariaDB 10.11 to 11.x only. Every session checks `VERSION()` first and stops on MySQL, an older MariaDB or MariaDB 12 (which runs optimizer hints the guard does not check) with "the server is 8.0.46 - mariadb-axi supports MariaDB 10.11 to 11.x".
- Read sessions run without `ANSI_QUOTES`, `NO_BACKSLASH_ESCAPES`, `MSSQL`, `ORACLE` and the other lexing modes, whatever the server's `sql_mode`, so queries must use default MariaDB quoting (`'text'`, `` `name` ``).
- `t.nextval` is refused even outside Oracle mode, because the guard cannot know the server's sql_mode.

## Recipes

These are the flows in `test/integration/scenarios.test.ts`. The fixes need the local-only [`mariadb-rw-axi`](https://github.com/ca669/mariadb-axi/tree/main/packages/mariadb-rw-axi).

**Slow query: find the table scan, check the fix.**
```sh
mariadb-axi explain "SELECT id, total FROM orders WHERE status = 'paid' AND created_at >= '2026-10-01'"
# -> 1,SIMPLE,orders,ALL,... (a full table scan)
mariadb-rw-axi exec "CREATE INDEX by_status_created ON orders (status, created_at) ALGORITHM=INPLACE LOCK=NONE"
mariadb-axi explain "<same query>"
# -> 1,SIMPLE,orders,range,...,by_status_created,...
mariadb-axi explain --analyze "<same query>"   # adds r_rows and r_filtered: what the query really read
mariadb-axi explain --format json "<same query>"  # costs, conditions and used key parts
```

**An FK migration fails: types first, then orphan rows.**
```sh
mariadb-axi describe reviews     # order_id,int(11) ...
mariadb-axi describe orders      # id,bigint(20) unsigned ... -> "Foreign key constraint is incorrectly formed" until the types match
mariadb-axi query "SELECT r.id, r.order_id FROM reviews r LEFT JOIN orders o ON o.id = r.order_id WHERE o.id IS NULL"
```

**"Illegal mix of collations": find the drifted column.**
```sh
mariadb-axi query "SELECT TABLE_NAME, COLUMN_NAME, COLLATION_NAME FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND COLUMN_NAME = 'email'"
mariadb-axi query "SELECT c.email, l.plan FROM customers c JOIN legacy_users l ON l.email COLLATE utf8mb4_general_ci = c.email"
```

**Check a migration against the ORM entity.**
```sh
mariadb-axi describe orders      # columns, generated columns, indexes, foreign keys, checks, triggers
mariadb-axi query "SELECT CONSTRAINT_NAME, CHECK_CLAUSE FROM information_schema.CHECK_CONSTRAINTS WHERE CONSTRAINT_SCHEMA = DATABASE()"
mariadb-axi query "SELECT TRIGGER_NAME, ACTION_TIMING, EVENT_MANIPULATION FROM information_schema.TRIGGERS WHERE EVENT_OBJECT_TABLE = 'orders'"
mariadb-axi query "SHOW CREATE TABLE orders" --full
```

## Connections

- **Profiles:** `auth login` creates one. The password goes in the OS keychain and the rest goes in `~/.config/mariadb-axi/config.json`. Profiles and keychain entries are separate from an installed mysql-axi.
- **Env override:** `MARIADB_AXI_URL=mariadb://user:password@host:port/database` overrides the profiles. The port defaults to 3306, and `mysql://` URLs are accepted too.
- **Picking a profile:** use `-p/--profile <name>` (before or after the command), or `MARIADB_AXI_PROFILE` for a single command.

## Scripts

Output is strict [TOON](https://github.com/toon-format/toon) apart from raw text (plans, DDL) between `---` fences. For scripts, `--json` anywhere on the line prints the same payload as JSON, with raw text as a string field (`plan`, `create_table`, `explain`); errors keep their exit code:

```sh
mariadb-axi query "SELECT id, status FROM orders LIMIT 5" --json | jq -r '.result[]?.id'
```

## Live overview

Run `mariadb-axi` with no command to see the server version, then the default database's tables, or the largest databases when no database is set, and the next commands to try. It reads through the same read-only session as every other command, with short limits: 3 s to reach the server and 10 s in total. When it cannot connect it prints `live: unavailable - <why>` with a hint and still exits 0. `-p` and `-d` work without a command: `mariadb-axi -p staging -d shop`.

```text
$ mariadb-axi
bin: ~/.npm-global/bin/mariadb-axi
description: "READ-ONLY MariaDB CLI for agents - explore schemas and run capped read queries, with TOON output. Writes are refused by a client-side guard plus a read-only session (not a grant check)."
mode: READ-ONLY - one SELECT/WITH/VALUES/SHOW/DESC/EXPLAIN statement per call; results capped at 50 rows
connection: "app@127.0.0.1:3306/shop (profile dev)"
server: MariaDB 10.11.20
database: shop - 4 tables; 1 views; 2.3 MB
tables[5]: customers,order_items,orders,paid_orders,reviews
help[2]:
  - Run `mariadb-axi tables` for row estimates and sizes; `mariadb-axi describe <table>` for columns and indexes
  - Run `mariadb-axi query "<sql>" -p <profile> -d <database>` or `mariadb-axi explain "<select>"`; `mariadb-axi <command> --help` for flags
```

## Agent integration

There are two ways to tell an agent about `mariadb-axi`. You only need one.

| | Session hook | Skill |
|---|---|---|
| Install | `mariadb-axi setup hooks` | `npx skills add ca669/mariadb-axi --skill mariadb-axi` |
| What the agent gets | a summary at every session start (about 200 tokens): the connection, the profiles, what the last session in this directory ran, and the commands to try | a short skill that loads when a task needs MariaDB and points at `npx -y mariadb-axi --help` |
| Cost | every session | only when the task needs it |
| Agents | Claude Code, Codex, OpenCode | any agent that reads [Agent Skills](https://agentskills.io) |

### Session hook

`mariadb-axi setup hooks` installs two hooks:

- **Session start** (Claude Code, Codex, OpenCode) runs `mariadb-axi context`, which prints the summary below. It reads only the config file. It never connects or reads the keychain, so it adds no delay.
- **Session end** (Claude Code) runs `mariadb-axi context end`. It reads the session transcript and records which `mariadb-axi` commands ran: command names, counts and the `-p`/`-d` values, never SQL or other arguments. The record goes in `~/.config/mariadb-axi/sessions.json`, keyed by directory, and the next session in that directory sees it as `last_session`.

The agent then knows the tool and the database before its first command, instead of spending turns on `--help`. In the upstream benchmarks agents with the hook needed 15-33% fewer turns than without it.

```text
$ mariadb-axi context
bin: ~/.npm-global/bin/mariadb-axi
description: "READ-ONLY MariaDB CLI for agents - explore schemas and run capped read queries, with TOON output. Writes are refused by a client-side guard plus a read-only session (not a grant check)."
mode: READ-ONLY - one SELECT/WITH/VALUES/SHOW/DESC/EXPLAIN statement per call; results capped at 50 rows
profiles[1]{name,target,active}:
  dev,"app@127.0.0.1:3306/shop",true
last_session: 2026-10-22 - query 6; describe 3; tables 1 - profile dev; database shop
help[3]:
  - Run `mariadb-axi` for live server state; `mariadb-axi --help` for commands
  - Run `mariadb-axi find <name>`, `mariadb-axi tables`, `mariadb-axi describe <table>...` or `mariadb-axi sample <table>` to explore
  - Run `mariadb-axi query "<sql>" -p <profile> -d <database>` or `mariadb-axi explain "<select>"`; `mariadb-axi <command> --help` for flags
```

| Command | Applies to | Files written |
|---|---|---|
| `mariadb-axi setup hooks` | every session of yours | `~/.claude/settings.json`, `~/.codex/hooks.json`, `~/.config/opencode/plugins/` |
| `mariadb-axi setup hooks --project` | everyone working in this repository (commit the files) | `.claude/settings.json`, `.codex/hooks.json`, `.opencode/plugins/`; Codex also needs `[features] hooks = true` in `~/.codex/config.toml`, which this adds |
| `mariadb-axi setup hooks --local` | only you, only in this repository (Claude Code) | `.claude/settings.local.json`; it says so if git would commit the file |

- **Install first:** run setup from a global install (`npm install -g mariadb-axi`). An `npx` or `pnpm dlx` copy is refused: its cache is not on PATH in later sessions, so the hook would break.
- **Scope:** run `--project` and `--local` from the repository root. `setup status` and `setup uninstall` take the same flag. The hook runs `mariadb-axi` when that is on your PATH, so a committed `--project` hook works for teammates who install it too; otherwise it stores the absolute path of your install.
- **Repairs:** rerun `setup hooks` after you upgrade or move the install. It rewrites the hook command and is a no-op when nothing changed. `setup status` shows `broken` or `outdated` when a rerun is needed.
- **Other hooks:** setup changes only its own hooks. It recognises them by the binary name and `context` argument, and leaves any other hook alone, an installed mysql-axi's included.

### Skill

`npx skills add ca669/mariadb-axi --skill mariadb-axi` installs [`skills/mariadb-axi/SKILL.md`](skills/mariadb-axi/SKILL.md). It carries no live state and no per-session cost: the agent loads it when a task needs MariaDB, and it points at `npx -y mariadb-axi --help` for current guidance. The file is generated from the CLI's own description, and CI fails when it is stale.

MIT licensed.

## Benchmarks

mariadb-axi has not been benchmarked on MariaDB yet. Upstream [mysql-axi](https://github.com/cmosgh/mysql-axi#token-usage) measured its CLI on MySQL 8 with headless Claude Code (Haiku, Sonnet and Opus), against the plain `mysql` client and the read-only `mysql-mcp-server`. Every arm answered every task correctly. With the [session hook](#session-hook), the agent read 4-44% less tool output than with `mysql` in the everyday tasks, at 6-16% more total tokens. Without the hook, discovering the tool through `--help` cost extra turns. The skill arm cost the most, because enabling skills adds about 2,000 tokens to every turn. On large tables (measured with Haiku only), the MCP server returned about 2.4 times as much output as mysql-axi, because it applies no row or cell caps.

The suite in `test/tokens/` runs the same tasks against its own MariaDB 10.11 container (`pnpm run test:tokens`, local only). `pnpm run tokens:readme` then fills in the sections below.

### Token usage

<!-- token-usage:start -->
Not measured on MariaDB yet.
<!-- token-usage:end -->

### Accuracy

<!-- accuracy:start -->
Not measured on MariaDB yet.
<!-- accuracy:end -->

### Large tables

<!-- large:start -->
Not measured on MariaDB yet.
<!-- large:end -->

<!-- axi-tools:start -->
## Other AXI tools

- [`mysql-axi`](https://github.com/cmosgh/mysql-axi): Read-only MySQL CLI for agents, plus `mysql-rw-axi` (write-capable MySQL CLI for agents, loopback hosts only) - the upstream of this fork
- [`mariadb-rw-axi`](https://github.com/ca669/mariadb-axi/tree/main/packages/mariadb-rw-axi): Write-capable MariaDB CLI for agents, loopback hosts only
- [`atl-axi`](https://github.com/cmosgh/atl-axi): Atlassian Jira Cloud CLI for agents
- [`bb-axi`](https://github.com/cmosgh/bb-axi): Bitbucket Cloud CLI for agents
- [`hetzner-axi`](https://github.com/cmosgh/hetzner-axi): Hetzner Cloud CLI for agents
- [`mongo-axi`](https://github.com/cmosgh/mongo-axi): Read-only MongoDB CLI for agents, plus `mongo-rw-axi` (write-capable MongoDB CLI for agents, loopback hosts only)
- [`secrets-axi`](https://github.com/cmosgh/secrets-axi): Secrets guard CLI for agents
- [`stackit-axi`](https://github.com/ca669/stackit-axi): StackIT Cloud CLI for agents
- [`ts-axi`](https://github.com/cmosgh/ts-axi): TypeScript symbol CLI for agents
<!-- axi-tools:end -->
