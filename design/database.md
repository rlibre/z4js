# The `Database` object

## Why

`Model` is the programming model of every z4 application, whatever its database.
Today it assumes a single database: a static connection (`Model.connection`), a single
transaction in progress in an `AsyncLocalStorage`, a single migration. It is therefore
impossible, for instance, to read an existing MariaDB database and write to another
one, or to copy a MariaDB database to Postgres.

Proven model: Django (named databases, `using`) and Rails (`connects_to`), and the
`DataSource` of TypeORM.

## The database becomes an object

- `Database` carries what `Model` carried as statics: a name, the registry of its
  models (names unique within the database), its connection, the "open" flag, its
  transaction in progress (its own `AsyncLocalStorage`).
- `Database.main` always exists: the only global state left.
- Another database is declared at import, like a model:
  `export const legacy = new Database( "legacy", { readOnly: true } )`.
- Each `Database` registers itself in a list: `serve` refuses to start if a database
  has models but was not opened.

## The model

- Constructor: `super( "notes", { priority: 50, database: legacy } )`; without
  `database`, it is `Database.main`. (Signature break.)
- `this.db`: the transaction in progress of **its** database, else its connection.
- `this.dialect`: the dialect of its database (see [drivers.md](drivers.md)).
- A model created after its database was opened throws.

## `open( connection, options )`: the only public call

Puts the database in service, in this order:
1. reads the dialect carried by the connection; a connection without a z4js dialect is
   refused; a connection already given to another database is refused (otherwise the
   second Postgres lock would be refused with a false "another instance" message);
2. takes the single-instance lock, or, for a read-only database, checks that the
   connection is read-only;
3. migrates its models in one transaction (unless read-only);
4. validates its models (`onValidate`).

Migration and validation stay internal (easy to expose later if a need appears).
`check( connection, options )` plays everything then rolls back (dry run); refused
with MySQL/MariaDB (see [drivers.md](drivers.md)).

Gone: `Model.updateAll`, `Model.checkAll`, `Model.validateAll`, `Model.transaction`,
`Model.ensure`.

## Transactions

- `database.transaction( fn )`, nested as a savepoint as today.
- A transaction covers its own database only. **A model of another database, called
  inside, works on its own database, outside the transaction** (Django and Rails
  behaviour). A real transaction across two databases is impossible, and throwing
  would forbid legitimate cases.
- This choice allows **copying a database into another one**: the source database is
  opened first (read-only), then the migration of a model of the target reads the
  source through its models and writes on its side, if its table is empty. Atomic on
  the target side, replayable, no SQL outside the models. Large copy: set
  `maxTransactionMs`, read by pages (the SQLite of z4js has no cursors).
- The migration is atomic per database, no longer globally.

## Single-instance lock

Taken database by database in `open` (two instances must share no database): Postgres
advisory lock (per schema), MySQL/MariaDB `GET_LOCK`, SQLite exclusive mode
(connection option). No lock on a read-only database (often shared with other
applications: it would block a second z4 application reading it).

## Read-only database

`new Database( name, { readOnly: true } )`:
- **no migration**: a model of this database that defines `onMigrate` is refused at
  startup;
- **no versions table**;
- **no single-instance lock**;
- **read-only enforced by the server**: `open` checks that the connection is
  read-only (the application opens it so: `readOnly` option of the driver); even a
  bug cannot write anything;
  - SQLite: the file is opened read-only, a real guarantee;
  - Postgres: `readOnly` sets `default_transaction_read_only`, which `open` checks;
    it is only a default that a session may change (`set transaction read write`):
    the documentation says that the real guarantee is a role without write grants
    (agreed 2026-12-15);
- **validation**: each model checks in `onValidate` that what it needs exists
  (`hasTable`, `hasField`, `fieldType`, `hasIndex`, plain reads); otherwise the
  application refuses to start, with a message naming the model and what is missing.
- Limit: if the database changes while the application runs, it is only seen at the
  next query (500, logged).

## Versions

- Kept: applications sometimes use the number.
- Table `z4_versions` in **each database that migrates**: a migration and its version
  are written in the same transaction (all or nothing, except MySQL/MariaDB); a
  restored backup or a copied database keeps its versions.
- Migration: an existing `__versions` is renamed `z4_versions`.

## Rejected

- **Dropping the version number**: it is sometimes used.
- **Versions in table comments**: no comments in SQLite; a version belongs to a
  model, not to a table; the comments of an existing database belong to its
  administrator.
- **Versions of every database in one chosen database**: the version and the
  migration are no longer in the same transaction; a database restored alone no
  longer matches.
- **Versions in a file**: diverges as soon as the database is restored or copied.
- **Versions table created only when needed**: replaced by the read-only database,
  which settles versions, lock and write protection at once.
- **`validateAll` calling `updateAll`** (or the reverse): each name must say what it
  does; `open` chains them.
- **One connection per process**: blocked the two-database cases.
