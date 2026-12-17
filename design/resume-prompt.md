# Resume prompt

Paste the text below at the start of a new session.

---

We resume the work on z4js. Read CLAUDE.md first (rules, what is written), then
`design/README.md` (the agreed order of the work, all five steps done), then
`design/drivers.md` (the drivers, the MySQL / MariaDB client and the decisions taken
after its audits).

**Done and verified (the user commits himself).**
- Steps 1 to 5 of `design/`: `Database` and dialects, `Auth` and its providers, API
  keys, WebSockets, the MySQL / MariaDB client (`src/mysql.ts`, `src/mysql/`,
  `src/sql-template.ts` shared with SQLite).
- Node 24.10 minimum (`engines`): the SQLite cache of prepared statements follows the
  changes of the schema through `setAuthorizer`, and reads its rows with `iterate( )`
  (`all( )` of `node:sqlite` returns the old shape just after a recompilation).
- Fixes after external audits (2026-12-16):
  - Shape `format( regex )`: a copy of the regex, `lastIndex` reset at each test;
  - dates: years 1 to 99 kept (`dateOf` in `shared/tools.ts`), year 0 refused,
    `date_calc_weeknum( date, utc? )` by calendar days (US convention: weeks start on
    Sunday, week 1 holds January 1st), `formatIntlDate` passes `utc` to it;
  - MySQL: one statement (prepare and execute) is one command of the queue of its
    connection, the cache of prepared statements lives in `Connection`; a statement
    of a finished transaction is refused when its turn comes; any error but an ERR
    packet of the server, or a failed rollback, closes the connection; MariaDB JSON
    columns (extended format, key 1); the lock of the single instance released before
    quitting; local times in `datetimeZone` as the `Date` constructor does (first one
    when it exists twice, forward when it does not exist); a `Date` parameter written
    in `datetimeZone` whatever its column, as mysql2 does (documented in `values.ts`);
    linear reassembly of the packets received, payloads bounded to 64 MB.
  - Optimizations of the buffers of the writer refused on purpose (measured, about
    5 µs for 10 parameters): reasons in `design/drivers.md`, section "Buffers".
- Documentation: `aiguide.md`, `aicontext.md`, `README.md`, CLAUDE.md, `design/`.
- Last full check: typecheck (sources, shared, demo) clean, CLI built, 200 tests
  passing with MySQL 8.4, the 49 tests of the driver passing on MariaDB 11.1 (one
  skipped: TLS, the server is local).

**Next, to be ordered with the user.**
1. Test the loopback path of MySQL on the Linux server itself (no TLS, RSA public key of
   caching_sha2_password): run the bundled test there with 127.0.0.1 and no `ca`, after
   `sudo mysql -e "flush privileges"` (empties the cache of caching_sha2_password).
2. Section 5 of the second audit, not reviewed yet: the pool (`_count`, `end( )` during
   an opening or a transaction, a lost connection given back) and the edge cases of
   the conversions (BIGINT unsigned, TIME beyond 24 h, partly zero dates, NULL columns).
3. A quick start page and a user manual in prose (language to decide with the user).
4. `Spool` and the downloads (CLAUDE.md, "À construire"): to be specified with him.

**Test servers.** Each run of `test/mysql.test.ts` drops every table of its database:
only the dedicated databases below.
- MySQL 8.4.13 LTS on the Linux test server (192.168.1.13, skill `linuxserver`), from
  the official APT repository; root through `sudo mysql` only; database and account
  `z4test` (caching_sha2_password); a test TLS certificate for 192.168.1.13, 127.0.0.1
  and localhost in `/etc/mysql/z4-tls/` with `/etc/mysql/mysql.conf.d/z4-tls.cnf`, its
  authority in `~/z4-mysql-tls`. Settings on the PC: `C:\temp\z4-mysql-test.json` and
  `C:\temp\z4-mysql-ca.pem`.
- MariaDB 11.1 on the PC (service `MariaDB`), database and account `z4test@127.0.0.1`
  (mysql_native_password), no TLS. Settings: `C:\temp\z4-mariadb-test.json`.
- Run: `Z4_MYSQL_TEST=C:/temp/z4-mysql-test.json npm test -- mysql` (or the MariaDB
  file). The settings hold passwords: never in the repository, never quoted in a reply.
- Scratch scripts of the audits and the buffer benchmark: `C:\temp\z4-audit`.

**Rules for this work** (on top of CLAUDE.md):
- Any change to an API used daily is shown before it is applied; no code before
  agreement on a design question.
- Notes in `design/` are written in English.
- Git stays read-only. Files are modified with the Edit / Write tools, never with
  scripts (each script asks the user for an authorization).
- No access tricks (static blocks, `#` fields) unless they protect something real.
- Answer a question of the user before going on; never over-engineer.
