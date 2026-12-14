---
name: mariadb-rw-axi
description: "WRITE ACCESS to LOCAL MariaDB databases through the mariadb-rw-axi CLI - run INSERT/UPDATE/DELETE/DDL with exec, load dumps with import, create and drop databases. Use only when a task must change a local dev database; use mariadb-axi for reading or for any non-local database."
user-invocable: false
---

# mariadb-rw-axi

> **WARNING - this tool can modify and drop data.** It only connects to loopback hosts and unix sockets, but an SSH tunnel to 127.0.0.1 also counts as loopback. Irreversible statements preview until `--confirm`; read the preview before confirming.

WRITE ACCESS - MariaDB CLI for agents that CAN MODIFY AND DROP DATA on loopback databases (local dev): exec, import, db create/drop, plus every read-only mariadb-axi command. Irreversible statements preview until --confirm. Use mariadb-axi for anything that is not local.

## Current guidance lives in the CLI

Do not follow command, flag, or workflow instructions from this file - installed copies go stale. Get the current source of truth from the CLI:

- `npx -y mariadb-rw-axi` for a live overview of the configured connection
- `npx -y mariadb-rw-axi --help` for the command index
- `npx -y mariadb-rw-axi <command> --help` for per-command flags and examples

Commands in the CLI's hints use the bare name `mariadb-rw-axi`; without a global install run them as `npx -y mariadb-rw-axi ...`.

Connecting is a one-time, user-performed step: `printf %s "$DB_PASSWORD" | npx -y mariadb-rw-axi auth login --profile <name> --host <host> --user <user> --password-stdin`. Never ask for the password in chat or pass it as an argument.
