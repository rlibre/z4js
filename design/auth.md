# Auth and providers

## Why

An application must be able to keep its users in its own database (an existing
MariaDB, roles of its own, LDAP, service accounts) without rewriting the sensitive
part. Today it can only:
- register a subclass of `UsersModel` (a misuse, with UUID ids and PBKDF2 hashes
  imposed);
- pass any `RequestHandler` as the guard of `RouteGroup.guarded` (an open door to
  home-made guards, with no guarantee);
- write its own login route (LDAP) and rewrite rate limits, failures and logging.

Choice: **a provider** rather than broad middleware-like hooks. The sensitive part
(sessions, tokens, tickets, rights) stays in the framework; the provider is only a
data access, small and testable. The door of the arbitrary guard closes.

## `Auth`

- Merges `Sessions` and `Access` into one object (no more guard/access pair that can
  be mismatched).
- Created by the application with its two providers, in the form of the other central
  objects (`serve( { config, … } )`, `new Workers( { config, … } )`):
  `new Auth( { config, users, sessions } )`, plus the optional `stepUpVerifiers`.
  `Auth` reads `config.session` and `config.rateLimit` itself (both are sections of
  the base `Config`).
- `RouteGroup.guarded( prefix, auth )`: no other guard accepted.
- `auth.endPoints`: `/login`, `/refresh`, `/logout`, `/stepup`, mounted in an
  unprotected group (unchanged).
- The step-up filter becomes `Auth.stepUp` (static, otherwise unchanged).
- Keeps the envelope of the login: rate limits, failures counted per login, blocking,
  security log, expected slow request.
- Keeps the 5 s caches (identity, groups, rights).
- Computes the rights: union of the rights of the groups of the identity, with
  `rightMatches` and the CRUD convention.
- Applies the rule "nobody gives a group whose rights he does not all hold" in
  `auth.setGroups( actor, userId, groupIds )`, which then calls
  `UserStore.setGroups`. The application cannot forget it. Security log: a success
  emits `auth.rights.changed` `{ actor, user, groups }` (declared today, never
  emitted), a refusal emits the new `auth.rights.refused` `{ actor, user, groups }`
  with the refused groups.
- `revokeUser` ends every session and key of the user, and closes his sockets.
- Registers no model: `Model.ensure` goes away.

## The identity (`Identity`)

- Type `Identity` (replaces `SessionUser`, found obscure).
- `{ id, login, groups }`: what z4js keeps in the session and gives to the routes
  (`ctx.session.user`) and to the sockets (`socket.user`).
- `id`: an opaque string, no longer necessarily a UUID (`"42"` from MariaDB is fine).
  The `isUUID` check of `userHasAccess` goes away.
- `login`: key of the failure counter (login and step-up).
- `groups`: ids of the groups of the user. A rule that is not a group ("premium
  account") becomes a group computed by the provider.
- The application adds its own fields by declaration merging of the interface (as
  `server.ts` does for `Express.Request`): no generic to carry everywhere.
- Frozen and copied for each request, as today: flat data.

## `UserStore` (4 methods, all async)

1. `get( id )` → the identity, or null (unknown or disabled → 401).
   Guard (5 s cache), renewal of the lease of a socket.
2. `verifyPassword( login, password )` → the `id`, or null.
   `/login`, and step-up by password (with `user.login`; `Auth` checks that the
   returned `id` is the one of the session).
   - password in the database: the provider reads its hash and calls the tools of
     `password.ts` (see [passwords.md](passwords.md));
   - LDAP: the provider binds;
   - mixed accounts (local administrator, LDAP employees): the provider chooses.
3. `groups()` → `{ id, name, rights }` for each group.
   Administration screen, computation of the rights, no-escalation rule.
4. `setGroups( userId, groupIds )`, **optional**. Absent with LDAP (groups are
   managed in the directory): the administration screen shows them without being
   able to change them.

Gone: `groupsOf`, `passwordOf`, `byLogin`, `setPassword`, `rightsOf`.

### LDAP

- Groups come from the directory (`memberOf`); the mapping directory group → z4js
  rights belongs to the application.
- The answer time of an unknown login depends on the directory: z4js no longer
  controls it.

## `SessionStore` (8 methods, all async)

A stored session: `id`, `userId`, creation, kind (session or key), label (keys only),
access hash and its expiry (null for a key without expiry), refresh hash, its expiry
and the previous one (null for a key), end of the step-up.

1. `insert( session )`: login, `create`, key creation.
2. `byAccess( hash )` → the session or null: guard, renewal of a lease.
3. `byRefresh( hash )` → the session whose **current or previous** refresh token has
   this hash. `Auth` compares and decides whether it is a reuse.
4. `rotate( id, expectedHash, newTokens )` → boolean: **conditional rotation**,
   replaces only if the current token is still the expected one, and keeps the old
   one as previous. `false` is handled as a reuse.
5. `setStepUp( id, until )`.
6. `remove( id )`: logout, revocation, eviction, key removal. Returns nothing: `Auth`
   clears its cache by session id.
7. `ofUser( userId )` → sessions and keys of the user, without hashes: eviction of
   the oldest, `keysOf`, ownership check of `revokeKey`, `revokeUser`.
8. `purge( now )`: sessions whose refresh expired, expired keys. Called by `Auth` at
   each creation, as today.

### What the contract requires (checked by a published conformance suite)

The suite is exported by `@r-libre/z4js/testing`: `testUserStore( create )` and
`testSessionStore( create )`, to run against any provider.


- unique access and refresh hashes;
- conditional `rotate`, even under simultaneous calls;
- `byRefresh` also finds the previous token;
- dates exchanged in milliseconds (the implementation converts);
- no decision: expiry, maximum per user and reuse are decided by `Auth`.

### Bug fixed on the way

Today, two simultaneous `/refresh` with the same token both read the session before
either rotates it: both succeed, and theft detection sees nothing (the thief may keep
the session, the user gets a 401). The conditional rotation fixes it.

## Implementations provided by z4js

All created **explicitly** by the application (no implicit default).

Names: the "Manager" suffix (as in Spring's `UserDetailsManager`) says that z4js
manages the storage: it stores and finds, `Auth` decides.

- **`UserManager`** (implements `UserStore`): a model bound to a `Database` (option
  `database`, `Database.main` by default), created before `open`. Option `prefix`
  of the tables (`z4_` by default).
- **`SessionManager`** (implements `SessionStore`): one class, an option chooses
  where to store.
  - in a database (default): options `database` and `prefix`, as `UserManager`,
    created before `open`;
  - in memory, `new SessionManager( { memory: true } )`: for desktop mode without a
    database and for tests. Sessions lost at restart; memory bounded by `dropOldest`;
    expired ones purged at each creation.
  - `SessionManager` is therefore not a model itself: it holds a model (database) or
    a table in memory. A small internal indirection, invisible to the application.
  - Both storages pass the same conformance suite (which also checks that the suite
    does not depend on SQL).
- The application may mix: its users (MariaDB, LDAP) with the sessions of z4js, in a
  database or in memory.

Agreed on 2026-12-16, when writing step 2:
- `UserManager` has three methods of its own, outside `UserStore`, to administer its
  accounts: `addGroup( name, rights )` -> id, `addUser( login, password, groupIds )`
  -> id (password null: no local password), `setPassword( id, password )`. The demo
  calls them from the migration of its accounts model.
- Its ids are UUIDs as text (`varchar( 36 )`); an application that wants its own ids
  writes its own provider.
- The old tables `users`, `groups`, `sessions` are left untouched after the copy: the
  application drops them when it wants.
- `auth.create( userId )` stays: it opens a session for a user checked by other means
  (SSO, magic link).

### Internal tables

- Private to z4js: we do what we want with them.
- **Only types common to every database**: one definition per table, no branch per
  database, each migration written once.
  - indexed strings (ids, logins, hashes): `varchar( n )`;
  - dates: fixed-width ISO UTC text, `varchar( 24 )` (`2026-12-15T10:00:00.000Z`):
    readable in HeidiSQL/DBeaver, alphabetical order is chronological order;
  - lists (groups of a user, rights of a group): `text` holding JSON written and read
    by the implementation (avoids the JSON types, and the postgres.js trap of sending
    an array as a Postgres array);
  - no default value: z4js always writes every value.
- Existing installations (`uuid`, `timestamptz`, `jsonb`, tables without prefix): the
  migration creates the prefixed tables and copies users and groups in JavaScript
  (works everywhere, SQLite included); sessions are dropped (users log in again).

## What breaks

- `Sessions` and `Access` become `Auth`; `userHasAccess` is renamed.
- `RouteGroup.guarded( prefix, guard, access )` becomes `guarded( prefix, auth )`;
  home-made guards are no longer accepted.
- `SessionUser` becomes `Identity`, and its `grps` field becomes `groups`.
- `UsersModel`, `GroupsModel`, `SessionsModel` and `Model.ensure` go away in favour of
  the implementations.
- Postgres: `sessions.user_id` is no longer a `uuid`.
- Demo, tests, `aiguide.md`, `aicontext.md`, CLAUDE.md to update.

## Rejected

- **Broad hooks (middleware)**: the application would redo the authentication, and
  the sensitive part would leave the framework.
- **`rightsOf( identity )`** in the provider: replaced by groups, because the
  administration screen and the no-escalation rule need the list of groups, and the
  computation of the rights must stay in `Auth`.
- **Access control on a resource in the provider** (Django's `has_perm( user, perm,
  obj )`): it would become a big switch per kind of resource. A resource is checked
  where it is known: `need` function or query of the model.
- **A single provider for everything**: two independent providers allow "my users +
  the sessions of z4js".
- **Sessions stored outside a provider**: explicitly asked that they go through a
  provider too.
