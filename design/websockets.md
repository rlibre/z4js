# WebSockets (`Channel`)

Reminder: `Channel` declares WebSocket addresses, as `EndPoints` does for HTTP. In a
guarded group, the client gets a ticket by a `POST` on the same address (guard +
`need`), then opens the socket with `?ticket=`.

Today: rights checked at opening only; the end of a session does not close its
sockets (the ticket carries only the user); a refused ticket (unknown, expired, other
address) answers 401 without any log, although `auth.ticket.refused` is declared.
Decided: the refused ticket emits `auth.ticket.refused` `{ reason }`.

## A socket keeps its identity for its whole life

- Identity = user **and session** (or none, for an anonymous socket).
- The ticket carries the session id.
- An anonymous socket (unprotected group) stays anonymous. When the user logs in, the
  client opens a socket on the guarded address; the same `Channel` may be mounted in
  both groups (`/pub/live` and `/api/live`), and `socket.user` tells which case it is.
- Why: accepting a change of identity would let a thief keep a socket (and its
  subscriptions authorized for the victim) after the session is revoked, by renewing
  it with the token of his own account. And the application treats `socket.user` as
  fixed (`Tasks`, `LiveChannel`).
- `WSocket.user` is typed (`Identity`), no longer `any`.
- On the x4js client: a 1008 close triggers a reconnection (which fails cleanly if the
  access is really lost). Same code for the login or logout of the user.

## The end of a session always closes its sockets

Logout, `revokeUser`, reused refresh token, eviction above the maximum, removal of an
API key: z4js ends the session, it closes its sockets.

**Expiry**: a session that expires is not an event (the client stops refreshing).
The expiry watched is the one of the **refresh token** (pushed back by each
`/refresh`), not the one of the access token; for an API key, its own expiry, if any.
Without watching, a socket would survive forever (a stolen access token would give an
eternal socket). Watching without any query:
- every refresh goes through z4js, and there is a single instance;
- a table in memory "session → expiry, sockets", only for the sessions that have
  sockets;
- each refresh updates the expiry;
- one timer per session (not per socket), `unref`; at expiry: pushed back → re-armed,
  otherwise its sockets are closed;
- the last socket closed removes the entry.

Escapes: a session deleted outside z4js (SQL editor), seen at the next expiry.

## Optional lease: checking the access again

- Route option `leaseMinutes`. **Absent: no lease** (current behaviour: access
  checked at opening only; the end of the session still closes).
- With a lease, the client must renew before expiry. The answer of the ticket `POST`
  gives the delay (`{ ticket, renewIn }`): the client sets its timer from it.
- **Renewal by a control message on the socket** (no new `POST`): it carries the
  current access token (or the API key); z4js intercepts it before `onMessage` (the
  application never sees it), checks session, identity and rights of the route again,
  then extends the lease. Natural gesture on the client: at each refresh, also send the
  new token on its sockets.
- **Format of the control messages**: text frames starting with `\0` (U+0000) are
  reserved to z4js; the valid form is `\0z4:<command> <arguments>`, the renewal is
  `\0z4:renew <token>`. The test reads only the first byte (no parsing of the
  application's messages); no JSON message can start with `\0`. A message starting
  with `\0` that is not `\0z4:` followed by a known command closes the socket (1008):
  nothing ambiguous reaches `onMessage`. Binary frames are never inspected.
  Rejected: a JSON object with a reserved key (parses every message, collision
  possible), a plain text prefix without `\0` (collision possible with free text).
- **The token must belong to the same session as the socket**, otherwise 1008 close.
- A refused renewal emits the new security event `auth.lease.refused`
  `{ user, reason }`, with `reason` `"other session"`, `"unknown token"` or
  `"expired"` (a lost right is already logged by `hasRight` as `auth.forbidden`).
- The renewal updates the `socket.user` snapshot (same ids, fresh data).
- Lease expired without renewal: 1008 close.

## Access function (`need` as a function)

Checked **at opening only** (it reads the HTTP request of the ticket, which no longer
exists afterwards). The lease then checks only session, identity and rights. No extra
rule. A rule about the user gains from becoming a group (checked again by the lease).

## The ping stays apart

It only detects dead connections (frames handled by the browser, invisible to
JavaScript: a ticket cannot travel in them).

## Messages sent

- `socket.hasRight( right )`: check per send, with the caches of `Auth`, always up to
  date.
- The owner check ("this project") stays application code (subscription by message,
  checked in `onMessage`): addresses have no parameter.

## To write in the documentation of `Channel`

- a removed right applies to open sockets only with a lease, or through
  `socket.hasRight` when sending;
- disabling an account: call `revokeUser` (immediate close);
- `socket.user` is a snapshot: decide with `socket.hasRight`;
- sensitive actions go through HTTP (no filter nor step-up on messages);
- delays: a removed right is applied in HTTP within 5 s at most (cache).

## Agreed on 2026-12-16, when writing step 4

- `renewIn`, in the answer of the ticket `POST` of a route with a lease: half the
  lease, in seconds (the client renews with a margin, without computing it).
- Close reasons, all with the code 1008: `"session ended"` (end or expiry of the
  session), `"lease expired"`, `"renewal refused"`, `"invalid control message"`.
- `leaseMinutes` is a positive number of minutes (a fraction is accepted).
- The methods that link `Auth` to the sockets are public but reserved to `ws.ts`, absent
  from `aicontext.md`, like `database.register`.

## Rejected

- **Checking again at each ping** (30 s): imposed rhythm, and an access function cannot
  be evaluated again without a request.
- **`recheck` option** (`false` or a function called at the ping): one more concept for
  few cases.
- **Renewal by a new ticket `POST`**: replaced by the message on the socket, simpler for
  the client.
- **Switching from anonymous to identified on an open socket**: it would need an entry
  point "socket identified" to rebuild the state of the application.
- **Forbidding the access function on a `Channel`**: finally kept, checked at opening
  only.
