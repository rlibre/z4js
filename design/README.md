# Design notes: users, sessions, databases, drivers, WebSockets

Notes from the design discussion of 2026-12-15. They record what was **decided**
(and why), what was **rejected** (so that it is not reopened), and what is still
**open**. No code has been written yet. The order of the work was agreed on 2026-12-15.

These notes are not published (the `files` field of `package.json` does not list them).

![Architecture](architecture.svg)

| File | Subject |
|---|---|
| [auth.md](auth.md) | `Auth`, the `UserStore` and `SessionStore` providers, `Identity`, rights, LDAP |
| [passwords.md](passwords.md) | `password.ts`: dummy work, legacy hashes left to the provider |
| [api-keys.md](api-keys.md) | API keys: permanent sessions |
| [database.md](database.md) | The `Database` object, `open`, read-only databases, versions, transactions |
| [drivers.md](drivers.md) | Dialects carried by the drivers, sub-paths, `postgresql()`, MySQL/MariaDB client |
| [websockets.md](websockets.md) | Fixed identity of a socket, end of session, lease, renewal |
| [open-points.md](open-points.md) | Names, details to settle, documentation to update |

## The common thread

- **z4js keeps the sensitive logic**: login, tokens, rotation, theft detection,
  step-up, rate limits, security log, tickets, rights.
- **Storage is delegated** to providers (the Auth.js adapter model): they store and
  find, they decide nothing.
- **z4js provides its own implementations** (in a database, and sessions in memory),
  created explicitly by the application, as it creates its connection: no implicit
  default, no table created unless the application asked for it.
- **`Model` stays the programming model** of every application, whatever its
  database; a database is an object, and each driver brings its dialect.
- **Each database has its limits**: no universal layer of types. The internal tables
  of z4js stick to the common subset (`varchar`, `text`).

## Order of the work (agreed on 2026-12-15)

1. `Database` and dialects carried by the drivers (`sqlite`, `postgresql`). Done on
   2026-12-15.
2. `Auth`, `UserStore`, `SessionStore`, implementations, `password.ts`. Done on
   2026-12-16.
3. API keys. Done on 2026-12-16.
4. WebSockets: fixed identity, end of session, lease. Done on 2026-12-16 (the x4js
   client, reconnection on 1008 and renewal, is outside this repository).
5. MySQL/MariaDB client (separate work). Done on 2026-12-16: tested on MySQL 8.4 (Linux
   test server, TLS) and MariaDB 11.1 (local, no TLS), then reviewed after two external
   audits (transactions, cache of prepared statements, time zones, buffers; see
   [drivers.md](drivers.md)).

Agreed with the order:
- Step 2 creates `z4_sessions` complete (kind, label, nullable expiries): step 3
  adds no migration of this table.
- Until step 4, `revokeUser` ends sessions and keys, and sockets keep their current
  behaviour.
- Each step ends with typecheck, tests and demo working, and `aiguide.md`,
  `aicontext.md` and CLAUDE.md up to date; nothing is left for a final pass.
