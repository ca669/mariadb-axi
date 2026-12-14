# mariadb-axi

Fork of [mysql-axi](https://github.com/cmosgh/mysql-axi) by Cristian Mos, adapted to MariaDB 10.11 only.

Two [AXI](https://axi.md) MariaDB CLIs for agents, built from one shared core:

| Package | Can write? | Hosts | Use for |
|---|---|---|---|
| [`mariadb-axi`](packages/mariadb-axi) | **No.** Client-side guard plus read-only session | any | reading any database |
| [`mariadb-rw-axi`](packages/mariadb-rw-axi) | **Yes.** `exec`, `import`, `db` | loopback and unix sockets only | changing a local dev database |

These are two separate packages, so installing or allowing only `mariadb-axi` means an agent has no write command available. Both need MariaDB 10.11 to 11.x; for MySQL use [mysql-axi](https://github.com/cmosgh/mysql-axi).

## Documentation

**[mariadb-axi](packages/mariadb-axi)** (read-only)
- [Safe to auto-approve](packages/mariadb-axi#safe-to-auto-approve): what the same agent statements do through the plain `mariadb` client, a read-only MCP server and `mariadb-axi`, verified against a MariaDB 10.11 container
- [How writes are blocked](packages/mariadb-axi#how-writes-are-blocked) and [Limitations](packages/mariadb-axi#limitations): what the guard does **not** cover
- [Recipes](packages/mariadb-axi#recipes): slow queries, orphan rows, collation drift, checking a migration
- [Live overview](packages/mariadb-axi#live-overview) and [Agent integration](packages/mariadb-axi#agent-integration): a session hook that starts every agent session knowing the tool (`setup hooks`, `--project`, `--local`), or the skill instead
- [Benchmarks](packages/mariadb-axi#benchmarks): a summary of upstream mysql-axi on MySQL 8; not rerun on MariaDB yet
- [Connections](packages/mariadb-axi#connections): profiles, keychain, `MARIADB_AXI_URL`

**[mariadb-rw-axi](packages/mariadb-rw-axi)** (writes, loopback only)
- [What it does](packages/mariadb-rw-axi#what-it-does): `exec`, `import`, `db`, and which statements need `--confirm`
- [Recipes](packages/mariadb-rw-axi#recipes): restore and compare a dump, dedupe before a unique index, upsert, rerunnable fixes
- [Live overview](packages/mariadb-rw-axi#live-overview) and [Agent integration](packages/mariadb-rw-axi#agent-integration): a session hook only where writing is wanted (`--local`), or the skill instead
- [Connections](packages/mariadb-rw-axi#connections): separate profiles and keychain entries from `mariadb-axi`

## Install

```sh
npm install -g mariadb-axi
npm install -g mariadb-rw-axi   # only where an agent may write to a local database
```

## Layout

```
packages/core            shared code (private, bundled into both CLIs)
packages/mariadb-axi     read-only CLI
packages/mariadb-rw-axi  write CLI: exec, import, db, loopback rule
test/                    guard, unit, whole-CLI (mocked mysql2) and integration tests
```

## Development

```sh
pnpm install
pnpm run check              # typecheck, tests, bundle, skill freshness
pnpm run test:integration   # needs Docker: starts a throwaway MariaDB 10.11 container on a random loopback port
TOKENS_SUITE=accuracy TOKENS_MODEL=haiku pnpm run test:tokens   # local only, spends model tokens: efficiency|accuracy|large suites
pnpm run tokens:readme      # publish test/tokens/results/<suite>/<model>.json as the README tables
pnpm run safety:readme      # render the safety matrix that test/integration/safety.test.ts verifies
```

Both packages are released together: `npm version patch && git push --follow-tags` bumps the root and both packages, and the Release workflow stages both on npm (only from a `v*` tag, through the `npm` environment). Approve each staged version with 2FA (`npm stage list`, then `npm stage approve <stage-id>`), then check what npm shows with `node scripts/check-readme.mjs --npm <version>`.

MIT licensed. Copyright Cristian Mos (upstream) and Pascal Misler (this fork).

<!-- axi-tools:start -->
## Other AXI tools

- [`mysql-axi`](https://github.com/cmosgh/mysql-axi): Read-only MySQL CLI for agents, plus `mysql-rw-axi` (write-capable MySQL CLI for agents, loopback hosts only) - the upstream of this fork
- [`atl-axi`](https://github.com/cmosgh/atl-axi): Atlassian Jira Cloud CLI for agents
- [`bb-axi`](https://github.com/cmosgh/bb-axi): Bitbucket Cloud CLI for agents
- [`hetzner-axi`](https://github.com/cmosgh/hetzner-axi): Hetzner Cloud CLI for agents
- [`mongo-axi`](https://github.com/cmosgh/mongo-axi): Read-only MongoDB CLI for agents, plus `mongo-rw-axi` (write-capable MongoDB CLI for agents, loopback hosts only)
- [`secrets-axi`](https://github.com/cmosgh/secrets-axi): Secrets guard CLI for agents
- [`stackit-axi`](https://github.com/ca669/stackit-axi): StackIT Cloud CLI for agents
- [`ts-axi`](https://github.com/cmosgh/ts-axi): TypeScript symbol CLI for agents
<!-- axi-tools:end -->
