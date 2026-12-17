/**
 *     _____ __
 *    |__   /  / _
 *      /  /  /_| |_
 *     /  /\____   _|
 *    /_____|   |_|
 *
 * @file dialect.ts
 * @author Etienne Cochard
 *
 * @copyright (c) 2026 R-libre ingenierie
 *
 * Use of this source code is governed by an MIT-style license
 * that can be found in the LICENSE file or at https://opensource.org/licenses/MIT.
 **/

// What a database driver gives to the models: the common surface of a connection
// (Db, DbTransaction, DbRoot) and its Dialect, the few things that differ from one database
// to another (inspection of the tables, single-instance lock, timeouts...).
//
// Each connection function of z4js (sqlite( ), postgresql( )) attaches its dialect to
// the connection it creates; Database.open reads it once. A new driver brings its
// dialect: the models are not modified.

// ### Connections ##############################################################

/**
 * What the models need from a connection: postgres.js (Sql, TransactionSql) and the
 * SQLite of z4js (SqliteSql, SqliteTransaction) both fit it.
 */
export interface Db {
	/**
	 * Runs a tagged template query: the values are always bound as parameters.
	 */
	<T extends readonly object[] = Record<string, any>[]>( strings: TemplateStringsArray, ...values: any[] ): PromiseLike<T>;

	/**
	 * An identifier (table, column, index), quoted by the driver, to put in a query:
	 * db`select * from ${db( table )}`.
	 */
	( identifier: string ): unknown;
}

/**
 * The number of rows changed by a statement (update, delete): count of the result,
 * given by postgres.js and the SQLite of z4js.
 */
export function changedRows( result: unknown ): number {
	return Number( ( result as { count?: unknown } )?.count ?? 0 );
}

/**
 * A transaction in progress (postgres.js TransactionSql, z4js SqliteTransaction).
 */
export interface DbTransaction extends Db {
	/**
	 * Runs fn in a savepoint of this transaction, rolled back to it if fn throws.
	 */
	savepoint<R>( fn: ( db: DbTransaction ) => Promise<R> ): Promise<unknown>;
}

/**
 * A connection given to Database.open: it opens the transactions.
 */
export interface DbRoot extends Db {
	/**
	 * Runs fn in a transaction: committed when fn resolves, rolled back when it throws.
	 */
	begin<R>( fn: ( db: DbTransaction ) => Promise<R> ): Promise<unknown>;
}

// ### Dialect ##################################################################

/**
 * What differs from one database to another, for Database and Model. Implemented by
 * each driver. A table is located by its schema (null: the current one of the
 * connection) and its name.
 */
export interface Dialect {
	readonly name: string;				// "sqlite", "postgresql"
	readonly defaultSchema: string;		// schema of a table name without "schema." prefix; null: the current one
	readonly transactionalDdl: boolean;	// create / alter table undone by a rollback; false: Database.check is refused

	/**
	 * True if the connection cannot write (opened read-only): checked by Database.open
	 * for a read-only database.
	 */
	isReadOnly( connection: DbRoot ): Promise<boolean>;

	/**
	 * Takes the lock of the single instance of the application on this database, held
	 * for the life of the process. Throws if another instance holds it.
	 */
	lockInstance( connection: DbRoot ): Promise<void>;

	/**
	 * Opens the migration transaction. maxTransactionMs: its maximum duration, 0 = no
	 * limit, undefined = the setting of the connection.
	 */
	beginMigration<R>( connection: DbRoot, fn: ( db: DbTransaction ) => Promise<R>, maxTransactionMs: number ): Promise<unknown>;

	/**
	 * Bounds the wait for locks until the end of the transaction (interval "10s").
	 */
	setLockTimeout( db: Db, timeout: string ): Promise<void>;

	/**
	 * True if the table (or view) exists.
	 */
	tableExists( db: Db, schema: string, name: string ): Promise<boolean>;

	/**
	 * True if the table has this column.
	 */
	fieldExists( db: Db, schema: string, name: string, field: string ): Promise<boolean>;

	/**
	 * The type of the column as the database names it, null if there is no such column.
	 */
	fieldType( db: Db, schema: string, name: string, field: string ): Promise<string>;

	/**
	 * True if the table has this index.
	 */
	indexExists( db: Db, schema: string, name: string, index: string ): Promise<boolean>;

	/**
	 * Records the version of a model in the table z4_versions (insert or update).
	 */
	writeVersion( db: Db, model: string, version: number ): Promise<void>;

	/**
	 * True if the error says something about the access to the database (connection,
	 * lock, timeout...), not about the SQL: a dry run gives no verdict for those.
	 */
	isInfraError( e: unknown ): boolean;
}

// marks a connection made by a driver of z4js with its dialect
const DIALECT = Symbol( "z4js.dialect" );

/**
 * Attaches the dialect to a connection made by a driver: hidden, not enumerable, not
 * writable. Returns the connection itself.
 */
export function attachDialect<C extends object>( connection: C, dialect: Dialect ): C {
	Object.defineProperty( connection, DIALECT, { value: dialect } );
	return connection;
}

/**
 * The dialect attached to a connection, null if it was not made by a driver of z4js.
 */
export function dialectOf( connection: unknown ): Dialect {
	const isObject = typeof connection === "function" || ( typeof connection === "object" && !!connection );
	if( !isObject ) {
		return null;
	}

	return ( connection as Record<symbol, Dialect> )[DIALECT] ?? null;
}

/**
 * Writes the version of a model with an "on conflict" upsert: the SQL of SQLite and
 * Postgres. z4_versions is written in the SQL text (a table name cannot be a
 * parameter).
 */
export async function upsertVersion( db: Db, model: string, version: number ): Promise<void> {
	await db`insert into z4_versions ( model, version ) values ( ${model}, ${version} )
		on conflict ( model ) do update set version = excluded.version`;
}
