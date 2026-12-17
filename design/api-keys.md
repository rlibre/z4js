# API keys

Use case: an application that also identifies its users by a key, for a REST API
called by programs.

## Decision: a key is a permanent session

Stored by the `SessionStore`, like a session. Everything built on the session works as
is: lookup by hash in the guard, revocation, closing of the sockets, logging. A key
stored elsewhere (in the user provider) would have needed a second watching
mechanism, parallel to the sessions: a socket opened with a key would have had
nothing to be bound to.

## What a key is

- `z4k_` followed by 32 random bytes in base64url (43 characters). The prefix helps
  secret scanners and humans.
- Strict format: no import of existing keys (if there are some, they are renewed).
- Sent as an access token: `Authorization: Bearer z4k_…`.
- Only its SHA-256 hash is stored.
- Carries the rights of its user. For reduced rights, a program is a **service
  account** (a user of its own, with its groups): no "scopes" mechanism.

## What sets it apart from a session

- no refresh token;
- optional expiry, set at creation (without expiry: permanent);
- does not count in the maximum of sessions per user;
- never a step-up (a sensitive route answers 403);
- a label ("billing server").

## Several keys per user

One per program (only the leaked one is removed), and change without interruption
(create, deploy, remove the old one). The common case will remain a single key.

- **Limit per user** in the configuration: `session.maxKeysPerUser`, 10 by default,
  next to `session.maxPerUser`.
- Beyond it: **creation refused** (a key is never deleted silently: that would break a
  program).

## API: methods, not routes

The application decides who may create keys: it writes its routes around these
methods, with its `need` (and the step-up, recommended by the documentation).

- `auth.createKey( userId, label, expires? )` → the key, given once.
- `auth.keysOf( userId )` → id, label, creation, expiry; never the key.
- `auth.revokeKey( userId, keyId )`: checks that the key belongs to this user, ends its
  session, closes its sockets.
- `revokeUser` ends everything, keys included (disabling an account cuts its keys).
  For a password change, the application chooses whether to call `revokeUser`.

Agreed on 2026-12-16, when writing step 3:
- `auth.revokeKey( actor, userId, keyId )`: the actor (an identity) goes in the log.
- `createKey( userId, label, expires?: Date )`; `keysOf` gives `created` and `expires`
  as `Date` (ms in the store).
- `ctx.session.kind` is `"session"` or `"key"`: Auth refuses the step-up to a key
  with it, and an application may refuse a key on a route.
- Errors: above `session.maxKeysPerUser`, `HttpError( 409, "too many keys" )`; a key
  unknown or of another user in `revokeKey`, `HttpError( 404 )` (its existence is not
  told); an empty label or one above 100 characters, or an expiry already past,
  `HttpError( 400 )`. `session.maxKeysPerUser` at 0 forbids keys.

Security log: two more events, `auth.key.created` `{ user, key, label }` and
`auth.key.revoked` `{ user, key, actor }` (the actor tells the user removing his own
key from an administrator removing someone else's). An unknown key is logged as an
unknown token (`auth.unauthorized`).

## With WebSockets

- The ticket `POST` goes through the guard with the key; the socket is bound to the
  session of the key.
- If the route has a lease, the renewal message carries the key itself (it is the
  access token of this session).
- Key removed or expired: the socket is closed.

## Rejected

- **The key in the user provider** (`byApiKey`): no session, so no revocation of the
  sockets.
- **A single key per user with a grace period** (Stripe model): several keys
  preferred.
- **Routes built into `auth.endPoints`**: they would impose a policy on the
  application.
- **Postponing the subject**: the need exists (REST API).
