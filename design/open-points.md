# Open points

## Names decided

- Interfaces of the providers: `UserStore` and `SessionStore` (as the `Store` of
  express-session: they store and find, they decide nothing).
- Implementations of z4js: `UserManager` and `SessionManager` (option `memory` for
  sessions in memory). Rejected: `SqlUsers`/`SqlSessions` ("why talk about SQL,
  imagine MongoDB one day": the interfaces do not talk about SQL, a MongoDB provider
  would implement them directly), `DatabaseUsers`, `ModelUsers`, `LocalUsers`,
  `Users`/`Sessions`, `MemorySessionManager` (too long), `MemorySessions` ("Manager"
  must show).
- The identity: `Identity` (replaces `SessionUser`, found obscure). Rejected:
  `AuthUser`, `User` (clashes with the `User` type of almost every application),
  `UserSession` (would rather name the session itself).
- The Postgres connection function: `postgresql( url, options )`.
- The type of `ctx.session` (`{ id, user, stepUpUntil }`): `Session` (replaces
  `RequestSession`). Rejected: `UserSession` (longer, repeats the `user` field),
  `RequestSession` (a socket has its session too).
- The constructor of `Auth`: `new Auth( { config, users, sessions } )` (optional
  `stepUpVerifiers`), the form of `serve` and `Workers`. Rejected:
  `new Auth( config.session, { users, sessions, rateLimit: config.rateLimit } )`.
- Checking a right: `auth.hasRight( user, right )` (replaces
  `access.userHasAccess`) and `socket.hasRight( right )`: the same check, the same
  cache. Rejected: `can` (evokes actions rather than named rights), `userHasAccess`.
- API key limit per user: `session.maxKeysPerUser`, 10 by default, next to
  `session.maxPerUser` (a key is a permanent session).
- Option of the MySQL/MariaDB client for double-encoded data (UTF-8 bytes stored in
  `latin1` columns by an old application): `legacyUtf8Latin1`. Rejected:
  `utf8InLatin1`, `doubleEncoded`, `legacyUtf8InLatin1`.
- Other options of the MySQL/MariaDB client: `datetimeZone` (`"UTC"` by default) and
  `tinyIntBoolean` (`true` by default).
- Provider conformance suite: export `@r-libre/z4js/testing` (a sub-path imported by
  tests only, never bundled), functions `testUserStore( create )` and
  `testSessionStore( create )`, declared with `node:test` (no dependency); `create`
  makes a fresh provider for each test. The tests of z4js use it against
  `UserManager`, `SessionManager` and `SessionManager( { memory: true } )`. It lives in
  `src/` since `test/` is not published.

## Details to settle

- MySQL 8.4 server for the tests: postponed to the start of the MySQL client work
  (prerequisite), on the Linux test server, by the official APT repository or Docker;
  the installation needs the user's agreement at that time.
- Conversion of URL parameters in Shape (older open point, unchanged).

## To update with the code

- `aiguide.md`, `aicontext.md` (API changes).
- CLAUDE.md (sections "Déjà écrit" and "Choix techniques validés").
- The demo (`main.ts`, `models.ts` which writes directly into `users`/`groups`, `/me`).
- The tests (`model.test.ts`, `session.test.ts`, `helpers.ts`).
- The x4js client: reconnection on 1008, renewal of the lease by message.
- The `iconv-lite` replacement of z4js has no `getEncoder` (only useful if a
  third-party driver needed it).
