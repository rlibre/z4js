# Drivers and dialects

## The driver carries its dialect

- A `Dialect` interface, implemented by each driver: what `Model` needs to work (name,
  inspection of the tables, single-instance lock, timeouts, options of the migration
  transaction, writing of the versions: `on conflict` or `on duplicate key update`),
  plus (agreed 2026-12-15): the read-only check of a connection, whether DDL is
  transactional (`check()` refused otherwise), and `isInfraError( e )`, the errors
  that say something about the access to the database (the exported `isInfraError`
  goes away). The options of `open` and `check` keep the name `MigrateOptions`.
- Each connection function of z4js attaches its dialect to the object it creates.
  `open` reads it once; the models get it through `this.dialect`.
- A new driver brings its dialect: `model.ts` is not modified.
- `isSqlite` and `dialectOf` go away (they sniffed the connection object, and the
  "else" branch assumed Postgres).
- The models of an application are written for its database: they need not test the
  dialect. The implementations of z4js do not need to either, since their tables use
  only common types (see [auth.md](auth.md)).

## Sub-paths, default export

- `@r-libre/z4js/sqlite`, `@r-libre/z4js/postgresql`, `@r-libre/z4js/mysql`.
- Each has a **default export**: `import database from "@r-libre/z4js/postgresql"`.
  Changing database changes only the path. It is the only default export of z4js: a
  comment in each module says why (interchangeability).
- `sqlite()` leaves the main export for its sub-path (break: one import line).
- With `sideEffects: false`, a bundle embeds only the imported driver.

## Postgres: `postgresql( url, options )`

- Calls postgres.js with the options of the application, then marks the resulting
  object with the Postgres dialect. **Returns the real `sql` object of postgres.js**:
  the application keeps everything (templates, `listen`/`notify`, cursors).
- Imposes the z4js settings at creation: UTC session, TLS required outside loopback.
- TLS, as for MySQL (agreed 2026-12-15): no TLS only on loopback or a Unix socket;
  whenever TLS is used, it is verified (chain and host name), loopback included.
  Accepted: `ssl: true`, `"verify-full"`, an object of TLS options (`{ ca }`...).
  Refused at creation: `"require"`, `"allow"`, `"prefer"` (postgres.js sets
  `rejectUnauthorized: false` for them), an object with `rejectUnauthorized: false`
  or `checkServerIdentity`. Checked on `sql.options`, the settings postgres.js
  computed from the options, the URL (`sslmode`) and the environment (`PGSSL`),
  before any connection (postgres.js connects at the first query).
- `postgres` moves from `dependencies` to optional peer dependencies (an SQLite
  application no longer installs it). It is already a dependency of z4js today,
  without being imported by `src/`.
- The name avoids `pg` (node-postgres) and `postgres` (would hide the library).

## MySQL and MariaDB: our own client

Same network protocol: one client and one dialect for both. The differences stay in
the SQL of the application (`returning` does not exist in MySQL; JSON is a real type
there). Separate work, after the providers.

### Why our own client

MySQL/MariaDB is a **secondary target**: a client reduced to what z4js needs is enough
(like `sqlite.ts`, "the simplest"), and adding 8 packages and 18,000 lines of
third-party code for a secondary target is even less justified (rule 6). A minimal,
strict client has a small surface: it can only do what is safe and refuses the rest.

### Scope

What it does:
- `utf8mb4` only (the server converts to `latin1` & co. columns; no conversion on the
  client side, so no `iconv-lite`);
- **connection option for double-encoded data**, `legacyUtf8Latin1: true`: declares `latin1` to the server and decodes UTF-8 on the
  client side, for reads and writes (reproduces the old application). Typical use: an
  old database opened read-only with this option, copied clean into a new database;
- TLS required outside loopback, optional on loopback; **whenever TLS is used, it is
  verified: certificate chain and host name**, everywhere, loopback included. Option
  `ca` for self-signed certificates (such as the `ca.pem` MySQL generates at
  installation). (`mysql2` checks the chain but not the host name unless
  `verifyIdentity` is set.)
- authentication `mysql_native_password` (MariaDB) and `caching_sha2_password`
  (MySQL 8). When the latter needs the full password: sent over TLS if the connection
  uses it; otherwise encrypted with the server's RSA public key (RSA-OAEP, `node:crypto`),
  **key retrieval allowed only on loopback**, decided from the address the socket is
  really connected to (127.0.0.0/8, ::1), never from the name `localhost`. Outside
  loopback TLS is mandatory, so retrieval is never needed there. Why: the only danger
  of key retrieval is a substituted key on the network path, impossible on loopback;
  MySQL 8.4 in local development then works without any option. Covers MySQL in Docker
  published on 127.0.0.1 and SSH tunnels. (`mysql2` and JDBC refuse retrieval unless
  `allowPublicKeyRetrieval` is set: generic libraries, they cannot assume our TLS rule.)
- prepared statements only (binary protocol), never values in the SQL text; cache of
  prepared statements per connection;
- pool, transactions, savepoints;
- conversions by the z4js rules: booleans, dates in UTC, safe integers, JSON
  recognized from the column metadata (MySQL JSON type, MariaDB extended metadata);
- cases of old databases:
  - zero dates (`0000-00-00`, and partly zero ones such as `2024-00-00`) read as
    null (as JDBC `convertToNull`); z4js never writes them;
  - `TIME` read as a string, sign included (`"-12:30:00"`): it is a duration as much
    as a time of day;
  - `DECIMAL` read as a string, as postgres.js does for `numeric`;
  - the session is in UTC (`time_zone = '+00:00'`): `TIMESTAMP` columns arrive in
    UTC. Option `datetimeZone` (IANA zone, `"UTC"` by default): `DATETIME` columns
    (no zone) are read and written in that zone, converted on the client side with
    `Intl` (named zones on the server need time zone tables, rarely loaded). At the
    autumn change, a local time that exists twice takes the first one; one that does
    not exist (spring) moves forward, as the `Date` constructor does for the local
    zone (and so `mysql2`). Agreed 2026-12-16, as `mysql2` does: a `Date` parameter is
    written in `datetimeZone` whatever its column, since the server does not say it
    (MySQL announces `DATETIME` for a `TIMESTAMP` parameter, MariaDB no type at all).
    With `"UTC"`, `DATE`, `DATETIME` and `TIMESTAMP` are all right; with another zone,
    `TIMESTAMP` and `DATE` are written as text (documented in `values.ts`). Rejected:
    the session in the zone of `datetimeZone` (the way of `mysql2` to get `TIMESTAMP`
    right): it needs the time zone tables on the server, loses an hour of `TIMESTAMP`
    instants at each autumn change, and would read `DATE` at local midnight;
  - option `tinyIntBoolean` (`true` by default): `TINYINT(1)` (the form of `BOOLEAN`)
    read as a boolean; `false` reads it as a number, for an old database storing small
    integers there. One setting for the whole connection;
- one statement, prepared then executed, is one command of the queue of its connection
  (2026-12-16, after an external audit): nothing can come between, so a statement
  started in a transaction runs before its commit or rollback, or is refused when its
  turn comes after them; the cache of prepared statements belongs to the connection
  and is used by one command at a time (no double preparation, no eviction of a
  statement in use). An error that is not an ERR packet of the server, or a failed
  rollback, closes the connection: the pool drops it;
- `readOnly` option that makes every connection of the pool read-only;
- dialect: `information_schema` with `database()`, `innodb_lock_wait_timeout`,
  `GET_LOCK` on a reserved connection kept for the life of the process.

What it refuses, with a clear message: clear-text authentication
(`mysql_clear_password`), RSA key retrieval outside loopback, `ed25519`, other character sets,
compression, multiple result sets, `maxTransactionMs` (MySQL only has a per-statement
limit).

Reuse: the template compiler of `sqlite.ts` (`compile`, `bind`, `ident`, the
`in`/`values`/`insert`/`update` helpers) moves to a shared module; only the quoting
of identifiers changes (backticks).

Estimate: about 2000 lines, plus 800 to 1200 lines of tests.

### Buffers (2026-12-16, after an external audit)

Measured with Node 26.3 (median of 7 series), before any change:

| Case | Time |
|---|---|
| encoding 1 / 10 / 100 integer parameters | 1.4 / 6.6 / 61 µs |
| a query with 10 parameters, cached, MariaDB on loopback | 116 µs |
| the same, MySQL over the local network | 1126 µs |
| reassembly of an 8 MB packet in TLS records of 16 KB | 536 ms |

- **Done: reassembly in linear time.** A packet split over several chunks was joined
  again at each chunk, copying everything received before. It is now joined once,
  when it is whole (8 MB in 16 KB chunks: 536 ms to 3.4 ms); whole packets in a chunk
  are still cut without a copy.
- **Done: the size of a payload received is bounded** by `MAX_ALLOWED_PACKET` (64 MB,
  the value declared to the server), parts of 16 MB joined included: a larger one
  closes the connection, so a server cannot make the client keep more.
- **Not done, on purpose: a contiguous growing `PacketWriter`**, `writeParams` in one
  writer with reserved zones for the NULL bitmap and the types, the header reserved in
  the writer to avoid its copy at sending, direct number reads in `PacketReader`. The
  list of small buffers joined once costs about 5 µs for 10 parameters: about 4 % of
  a query on loopback, under 1 % over a network. Not worth more code to maintain.
- **Kept on purpose: the copy of a BLOB returned to the application** (`Buffer.from`):
  without it, a small BLOB would keep alive the whole chunk it came in.

### Implicit commits (MySQL and MariaDB)

Each `create table`/`alter table` commits the transaction in progress:
- **migrations are not atomic**: a failure halfway leaves what was created (the
  migrations inspect the real state and are replayable: acceptable);
- **`check()` refused**: the rollback does not undo the created tables, the dry run
  would really change the database.

### Environment

- MariaDB 11.1 installed locally (service `MariaDB`, `C:\Program Files\MariaDB 11.1`).
  11.1 is a short-term release, no longer maintained.
- Minimum versions: **MariaDB 10.11** (LTS; `insert … returning` exists since 10.5)
  and **MySQL 8.4** (LTS; 8.0 out of support). Support dates quoted from memory: to
  check before writing them in the documentation.
- MySQL 8.4 to install for the tests (Linux test server).

## Drivers evaluated and rejected

- **`mariadb`** (official connector, 3.5.5): LGPL-2.1 licence, a grey zone once
  bundled into an application by `z4js build`.
- **`mysql2`** (3.27.0, MIT), read on 2026-12-15:
  - `disableEval` exists and switches both protocols to static parsers
    (`generate-function` stays bundled, never executed);
  - `iconv-lite`: only `getDecoder`/`getEncoder`, and only for a character set Node
    does not know (never with `utf8mb4`/`latin1`). The z4js replacement has no
    `getEncoder`;
  - reads MariaDB `json` columns (extended metadata);
  - authentication: native, `caching_sha2` (with RSA), `sha256`, clear text; no
    `ed25519`;
  - about 18,000 lines, 8 packages; `aws-ssl-profiles` required directly (probably
    bundled).
  - Rejected in favour of our minimal client (secondary target, no dependency).
- **Type abstraction by the dialect** (field capabilities, types named by the dialect,
  one subclass per database): useless, the internal tables use only common types;
  each database keeps its limits.
