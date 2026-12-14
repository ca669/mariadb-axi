---
name: mariadb-axi
description: "Read-only MariaDB access through the mariadb-axi CLI - list databases and tables, describe columns, indexes and foreign keys, sample rows, run capped SELECT/SHOW/EXPLAIN queries. Use whenever a task needs to look at data or schema in a MariaDB database. It cannot change data."
user-invocable: false
---

# mariadb-axi

READ-ONLY MariaDB CLI for agents - explore schemas and run capped read queries, with TOON output. Writes are refused by a client-side guard plus a read-only session (not a grant check).

## Current guidance lives in the CLI

Do not follow command, flag, or workflow instructions from this file - installed copies go stale. Get the current source of truth from the CLI:

- `npx -y mariadb-axi` for a live overview of the configured connection
- `npx -y mariadb-axi --help` for the command index
- `npx -y mariadb-axi <command> --help` for per-command flags and examples

Commands in the CLI's hints use the bare name `mariadb-axi`; without a global install run them as `npx -y mariadb-axi ...`.

Connecting is a one-time, user-performed step: `printf %s "$DB_PASSWORD" | npx -y mariadb-axi auth login --profile <name> --host <host> --user <user> --password-stdin`. Never ask for the password in chat or pass it as an argument.
