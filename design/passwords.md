# Passwords (`password.ts`)

## Decision: keep the three current functions

- `hashPassword( password )`: unchanged.
- `verifyPassword( password, stored )` → `true` or `false`.
  **Only change**: when `stored` is null (unknown login, account without a local
  password), it still does the PBKDF2 work (with a fixed salt), then returns `false`.
  The answer time does not tell which accounts exist, without the provider having to
  think about it.
  - No more dummy hash computed when `Sessions` is created: nothing is computed at
    import or at creation (no side effect), and the first request is not slower.
- `needsRehash( stored )`: unchanged.

The provider, in its `verifyPassword( login, password )`: reads its row, calls
`verifyPassword`, then, if it wants to and `needsRehash` says so, stores
`hashPassword( password )`. **The developer chooses** whether to rehash (the
`UserManager` of z4js does). Forgetting the rehash opens no hole: the hash simply
stays weaker.

Unchanged: NFC normalization, 64 characters at most, constant-time comparison, format
`pbkdf2-sha256$iterations$salt$hash`.

## Legacy hashes: entirely left to the provider

z4js provides no dedicated API. The three strategies stay possible with the three
functions, and the documentation will show them:

1. **Change nothing** (for instance another application reads the same table and
   expects SHA-256): the provider compares the legacy hash itself.
2. **Replace at login**: after a successful comparison of the legacy hash, the
   provider stores `hashPassword( password )`.
3. **Migrate at once (wrapping, OWASP recommendation)**:
   - migration: the provider stores `hashPassword( legacyHash )` with a mark of its
     own to recognize these rows (a column, or a prefix it adds and removes);
   - login on a marked row: `verifyPassword( sha256hex( password ), stored )` (a
     hexadecimal SHA-256 is 64 characters long: within the limit);
   - then, if it wants to, `hashPassword( password )` for the normal format.
   - The gain: no weak hash left in the database from the migration on, and every
     verification costs the same time.
   - The price: about 100 ms per account during the migration; the legacy
     transformation must be exact (encoding, case, salt): test it on a known account.

## Rejected

- **`checkPassword( password, stored, save, legacy )`** with a mandatory `save`
  parameter and named transformations: found too complicated.
- **`wrapLegacyHash` and a transformation option in `verifyPassword`**: useless, the
  wrapping is done with the existing functions.
- **scrypt** (reminder): 64 MB per request, refused.
