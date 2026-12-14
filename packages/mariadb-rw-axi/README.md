# mariadb-rw-axi

> [!CAUTION]
> **WRITE ACCESS. This tool can modify and DROP data.**
> It only connects to loopback hosts (127.0.0.0/8, ::1) and unix sockets, and nothing can override that. However, **an SSH tunnel to 127.0.0.1 also counts as loopback**: never tunnel it to a shared or production database.
> For reading, or for any database that is not a local dev copy, use the read-only [`mariadb-axi`](https://github.com/ca669/mariadb-axi/tree/main/packages/mariadb-axi).

MariaDB CLI for agents that need to change a **local** development database. It follows the [AXI](https://axi.md) principles and prints token-efficient [TOON](https://github.com/toon-format/toon). A fork of [mysql-rw-axi](https://github.com/cmosgh/mysql-axi/tree/main/packages/mysql-rw-axi) by Cristian Mos for MariaDB 10.11 to 11.x; MySQL is not supported.

```sh
mariadb-rw-axi auth login --profile local --user root --no-password -d shop_dev
mariadb-rw-axi exec "UPDATE orders SET status = 'paid' WHERE id = 42"
mariadb-rw-axi exec "TRUNCATE TABLE sessions"            # previews; nothing runs
mariadb-rw-axi exec "TRUNCATE TABLE sessions" --confirm  # runs
mariadb-rw-axi import dump.sql --confirm
mariadb-rw-axi db create shop_test
mariadb-rw-axi "SELECT COUNT(*) FROM orders"            # bare SQL runs as a read-only query
```

## Install

Only on machines where an agent may write to a local database:

```sh
npm install -g mariadb-rw-axi
```

Source: [ca669/mariadb-axi](https://github.com/ca669/mariadb-axi).

## What it does

- **`exec "<sql>"`:** runs one statement of any kind. Routine definitions with `BEGIN … END` bodies count as one statement.
  - **Needs `--confirm`:** `DROP`, `TRUNCATE`, `ALTER … DROP`, `ALTER … TRUNCATE PARTITION`, `ALTER … DISCARD TABLESPACE`, `REPLACE` (it deletes the conflicting row, and `ON DELETE CASCADE` children with it), `DELETE`/`UPDATE` without `WHERE`, `CREATE OR REPLACE TABLE`/`SEQUENCE`/`DATABASE`/`SCHEMA` (drops the existing object and its data) `CREATE OR REPLACE USER`/`ROLE` (drops its grants), `PURGE BINARY LOGS` and `RESET MASTER` (delete binary logs), and `SET STATEMENT … FOR` any of these. Executable comments (`/*!50700 … */`) are read both ways, as code and as skipped text, and either reading can need the confirmation. These show a preview until you pass it.
  - Everything else runs directly.
  - `affected_rows` counts rows actually changed. An `UPDATE` also reports `matched_rows`, so a rerun shows `affected_rows: 0`.
- **`import <file.sql|->`:** runs a script such as a `mariadb-dump` file, statement by statement, honouring `DELIMITER` lines. It previews until `--confirm` when the script contains irreversible statements. Statements autocommit: if one fails, the import stops and reports how many statements were already applied.
  - **Dumps made with `--databases`** contain `USE`/`CREATE DATABASE`. With a target database they are refused unless you pass `--skip-use` (load everything into the target) or `--follow-use` (write where the script says). Scripts that switch to a system schema are always refused.
  - The sandbox line that `mariadb-dump` writes first (`/*M!999999\- enable the sandbox mode */`) is for the `mariadb` client and is skipped. Versioned comments such as `/*M!100616 … */` run like any statement.
  - The preview and the summary name every database written (`writes_to`).
  - The file is streamed, so dumps larger than memory work; `-` (stdin) is spooled to a temp file first.
  - The summary counts server warnings and shows the first five (silent truncation, zero dates). DEFINER accounts that do not exist on this server are flagged, because their views, triggers and routines fail later with MariaDB 1449.
- **`db create|drop <name>`:** idempotent. `drop` previews the table count and size until `--confirm`, and system schemas are always refused.
- **Every `mariadb-axi` command** (`query`, `sample`, `describe`, `tables`, …). These **still run read-only**, so writes always go through `exec`. Bare SQL (`mariadb-rw-axi "SELECT …"`) runs as `query`; a bare write is refused with a pointer to `exec`. Reads get the same protection as `mariadb-axi`, shown in its [safety table](https://github.com/ca669/mariadb-axi/tree/main/packages/mariadb-axi#safe-to-auto-approve).
- **Rows** from `query` or from an `exec` that returns rows are capped at 50 (`--limit`, max 1000). A cut result reports the total, such as `rows: 50 of 72 shown`, and the `--limit` that shows them all.

The irreversible-statement detection is a best-effort check against mistakes, not a sandbox. The loopback rule is the real boundary.

## Recipes

These are the flows in `test/integration/scenarios.test.ts`.

**Restore a dump into a scratch database and compare it with the source.**
```sh
mariadb-rw-axi db create shop_restore
mariadb-rw-axi import shop.sql -d shop_restore             # preview: irreversible statements, writes_to
mariadb-rw-axi import shop.sql -d shop_restore --confirm   # add --skip-use for a --databases dump
mariadb-rw-axi query "SELECT (SELECT COUNT(*) FROM shop.orders) AS src, (SELECT COUNT(*) FROM shop_restore.orders) AS copy"
mariadb-rw-axi db drop shop_restore --confirm
```

**A unique index fails on duplicates: find them, keep the oldest, add the index.**
```sh
mariadb-rw-axi query "SELECT email, COUNT(*) AS n, GROUP_CONCAT(id ORDER BY id SEPARATOR ' ') AS ids FROM subscribers GROUP BY email HAVING n > 1"
mariadb-rw-axi exec "DELETE FROM subscribers WHERE id IN (SELECT id FROM (SELECT id, ROW_NUMBER() OVER (PARTITION BY email ORDER BY id) AS rn FROM subscribers) ranked WHERE rn > 1)"
mariadb-rw-axi exec "ALTER TABLE subscribers ADD UNIQUE KEY uq_email (email)"
```

**Upsert without losing child rows.** Prefer this to `REPLACE`, which deletes first:
```sh
mariadb-rw-axi exec "INSERT INTO customers (id, email, name) VALUES (1, 'a@example.test', 'Ada') ON DUPLICATE KEY UPDATE name = VALUES(name)"
```

**A one-off data fix that is safe to rerun.**
```sh
mariadb-rw-axi exec "UPDATE orders SET status = 'paid' WHERE id = 42"   # affected_rows: 1
mariadb-rw-axi exec "UPDATE orders SET status = 'paid' WHERE id = 42"   # affected_rows: 0, matched_rows: 1
```

## Live overview

`mariadb-rw-axi` with no command starts with the `WRITE-CAPABLE` warning and the loopback scope. It then connects with short limits and shows the server and the default database's tables, like [`mariadb-axi`](https://github.com/ca669/mariadb-axi/tree/main/packages/mariadb-axi#live-overview), reading through a read-only session. A profile outside the loopback rule shows as `live: unavailable` without connecting.

## Connections

- **Profiles:** `auth login` connects first, then stores the profile. The password goes in the OS keychain and the rest goes in `~/.config/mariadb-rw-axi/config.json`.
- **Separate from `mariadb-axi`:** the profiles, keychain entries and env vars are not shared, so read-write credentials are never visible to the read-only tool. They are separate from an installed mysql-rw-axi too.
- **Env override:** `MARIADB_RW_AXI_URL=mariadb://user:password@host:port/database` with a loopback host such as 127.0.0.1 (`mysql://` is accepted too).

## Scripts

Output is strict [TOON](https://github.com/toon-format/toon) apart from raw text (plans, DDL) between `---` fences. For scripts, `--json` anywhere on the line prints the same payload as JSON, with raw text as a string field (`plan`, `create_table`, `explain`); errors keep their exit code:

```sh
mariadb-rw-axi exec "UPDATE orders SET status = 'paid' WHERE id = 42" --json | jq '.exec.affected_rows'
```

## Agent integration

There are two ways to tell an agent about `mariadb-rw-axi`, and you only need one. Install either only where writing is wanted:

- **Session hook:** `mariadb-rw-axi setup hooks --local` covers one repository, for you only. At session start the agent gets `mariadb-rw-axi context`, which starts with the `WRITE-CAPABLE` warning and the loopback scope and never connects. At session end Claude Code records which commands ran, by name and count. It works like [`mariadb-axi`'s hook](https://github.com/ca669/mariadb-axi/tree/main/packages/mariadb-axi#session-hook), including `--project`, `setup status` and `setup uninstall`. With both tools installed, a common setup is `mariadb-axi setup hooks` for every session and `mariadb-rw-axi setup hooks --local` in the repositories whose local database the agent may change.
- **Skill:** `npx skills add ca669/mariadb-axi --skill mariadb-rw-axi` installs [`skills/mariadb-rw-axi/SKILL.md`](skills/mariadb-rw-axi/SKILL.md). It loads only when a task must change a local database, and costs nothing per session.

Allow `Bash(mariadb-rw-axi:*)` only in projects where an agent should change a local database.

MariaDB 10.11 to 11.x only. MIT licensed.

<!-- axi-tools:start -->
## Other AXI tools

- [`mysql-axi`](https://github.com/cmosgh/mysql-axi): Read-only MySQL CLI for agents, plus `mysql-rw-axi` (write-capable MySQL CLI for agents, loopback hosts only) - the upstream of this fork
- [`mariadb-axi`](https://github.com/ca669/mariadb-axi/tree/main/packages/mariadb-axi): Read-only MariaDB CLI for agents
- [`atl-axi`](https://github.com/cmosgh/atl-axi): Atlassian Jira Cloud CLI for agents
- [`bb-axi`](https://github.com/cmosgh/bb-axi): Bitbucket Cloud CLI for agents
- [`hetzner-axi`](https://github.com/cmosgh/hetzner-axi): Hetzner Cloud CLI for agents
- [`mongo-axi`](https://github.com/cmosgh/mongo-axi): Read-only MongoDB CLI for agents, plus `mongo-rw-axi` (write-capable MongoDB CLI for agents, loopback hosts only)
- [`secrets-axi`](https://github.com/cmosgh/secrets-axi): Secrets guard CLI for agents
- [`stackit-axi`](https://github.com/ca669/stackit-axi): StackIT Cloud CLI for agents
- [`ts-axi`](https://github.com/cmosgh/ts-axi): TypeScript symbol CLI for agents
<!-- axi-tools:end -->
