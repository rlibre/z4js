/**
 *     _____ __
 *    |__   /  / _
 *      /  /  /_| |_
 *     /  /\____   _|
 *    /_____|   |_|
 *
 * @file sqlite.ts
 * @author Etienne Cochard
 *
 * @copyright (c) 2026 R-libre ingenierie
 *
 * Use of this source code is governed by an MIT-style license
 * that can be found in the LICENSE file or at https://opensource.org/licenses/MIT.
 **/

// SQLite access in the tagged template style of postgres.js, built on node:sqlite (no
// dependency). Meant for small projects and desktop mode, Postgres stays the choice
// for sites. Imported from its own path, with a default export (see below):
//
//   import database from "@r-libre/z4js/sqlite";
//   const sql = database( join( config.data, "app.db" ), { exclusive: !config.debug } );
//   await Database.main.open( sql );
//
// Values are always bound as parameters, never written into the SQL text.
// node:sqlite is synchronous: a query runs as soon as it is awaited and returns an
// already settled promise, so the calling code is the same as with postgres.js.
//
// One connection only: while a transaction is open, the queries made outside of it
// wait in a FIFO queue and run once it ends, so they never land inside it.
//
// Conversions:
// - written: boolean -> 0/1, Date -> ISO text, plain object or array -> JSON text,
//   integers beyond Number.MAX_SAFE_INTEGER are refused (as numbers or bigints)
// - read: columns declared boolean, date / datetime / timestamp* or json are
//   converted back; integers beyond Number.MAX_SAFE_INTEGER are refused by node:sqlite
//
// The connection carries the SQLite dialect (dialect.ts): Database.open reads it.

// node:sqlite is loaded by the first sqlite( ) call only: a Postgres project never loads it
import type { DatabaseSync, SQLInputValue, SQLOutputValue, StatementSync } from "node:sqlite";
import { AsyncLocalStorage } from "node:async_hooks";
import type { Db, DbRoot, DbTransaction, Dialect } from "./dialect";
import { attachDialect, upsertVersion } from "./dialect";
import { compile, isActive, makeTemplateFunction } from "./sql-template";
import type { Helper, Query, Result, Row, TemplateRules, TransactionState } from "./sql-template";
import { dropOldest, errorCode, isDate, isIntNumber, isNumber, isPlainObject, isUIntNumber } from "./tools";

const DEFAULT_CACHE_SIZE = 100;
const FINISHED = "sqlite: the transaction is finished";
const DEFAULT_MAX_TRANSACTION_MS = 30_000;

// code of the error rejecting a transaction rolled back by maxTransactionMs
export const TRANSACTION_TIMEOUT_CODE = "SQLITE_TX_TIMEOUT";

const MAX_SAFE_BIGINT = BigInt( Number.MAX_SAFE_INTEGER );
const MIN_SAFE_BIGINT = BigInt( Number.MIN_SAFE_INTEGER );

// ### Types ####################################################################

// the queries and their results: the same for every driver of z4js
export { Helper, Query } from "./sql-template";
export type { Result, ResultMeta, Row } from "./sql-template";

/**
 * Options of a connection.
 */
export interface SqliteOptions {
	readOnly?: boolean;			// opened read-only: required by a read-only Database
	busyTimeout?: number;		// ms to wait when another process holds a lock on the file (node:sqlite default: 0)
	cacheSize?: number;			// prepared statements kept (least recently used are dropped), 0 disables the cache
	maxTransactionMs?: number;	// ms, a transaction still open after that is rolled back; 0 = no limit
	// the only connection to the file (single instance, z4js keeps state in memory): the
	// lock of the file is taken at the opening and held until end( ). another process or
	// thread (SQL editor, a worker) can neither read nor write it meanwhile: a second
	// instance fails to open. typically !config.debug
	exclusive?: boolean;
}

/**
 * Options of a transaction.
 */
export interface BeginOptions {
	maxTransactionMs?: number;	// replaces the one of the connection for this transaction only
}

/**
 * What both the connection and a transaction offer: what a model sees (Model<SqliteDb>).
 */
export interface SqliteDb {
	/**
	 * A query: runs when awaited, or is inlined when used inside another query.
	 */
	<T extends readonly object[] = Row[]>( strings: TemplateStringsArray, ...values: unknown[] ): Query<T>;

	/**
	 * An identifier, sql( "name" ), or a list / insert / update helper,
	 * sql( value, ...columns ), rendered according to the keyword before it.
	 */
	( value: unknown, ...columns: string[] ): Helper;
}

/**
 * The connection: opens the transactions, closes the file.
 */
export interface SqliteSql extends SqliteDb {
	/**
	 * Runs fn in a transaction: committed when it resolves, rolled back when it throws
	 * or after maxTransactionMs.
	 */
	begin<R>( fn: ( tx: SqliteTransaction ) => R | Promise<R>, options?: BeginOptions ): Promise<R>;

	/**
	 * Closes the database once the pending queries and transactions are done.
	 */
	end( ): Promise<void>;
}

/**
 * A transaction in progress.
 */
export interface SqliteTransaction extends SqliteDb {
	/**
	 * Runs fn in a savepoint of this transaction, rolled back to it if fn throws.
	 */
	savepoint<R>( fn: ( tx: SqliteTransaction ) => R | Promise<R> ): Promise<R>;
}

// the engine of each connection made here: the dialect reads its options
const engines = new WeakMap<object, Engine>( );

/**
 * Opens the SQLite file and returns its connection, which carries the SQLite dialect.
 */
function sqlite( path: string, options: SqliteOptions = {} ): SqliteSql {
	const engine = new Engine( path, options );
	const sql = makeSql( engine, null ) as SqliteSql;

	engines.set( sql, engine );
	return attachDialect( sql, SQLITE );
}

// the only default export of z4js: every driver path exports its connection function
// by default, so that changing database changes only the path of the import
export default sqlite;

// ### Values ###################################################################

// how SQLite compiles a template (sql-template.ts)
const SQLITE_RULES: TemplateRules = { name: "sqlite", quote: "\"", convert: toSqlite };

/**
 * The value as node:sqlite takes it, or throws. The error never contains the value,
 * only its position (pos, from 1) and kind.
 */
function toSqlite( v: unknown, pos: number ): SQLInputValue {
	switch( typeof v ) {
		case "string": {
			return v;
		}
		case "number": {
			// a float, or an integer that converts back exactly; otherwise refused below
			const isSafe = isNumber( v ) && ( !Number.isInteger( v ) || isIntNumber( v ) );
			if( isSafe ) {
				return v;
			}

			break;
		}
		case "bigint": {
			// a safe integer; otherwise refused below
			const isSafe = v >= MIN_SAFE_BIGINT && v <= MAX_SAFE_BIGINT;
			if( isSafe ) {
				return v;
			}

			break;
		}
		case "boolean": {
			return v ? 1 : 0;
		}
		case "object": {
			// null, bytes, a valid date, JSON for a list or a plain object; anything else
			// is refused below
			if( !v ) {
				return null;
			}

			if( v instanceof Uint8Array ) {
				return v;
			}

			// a valid date as ISO text; an invalid one is refused
			if( isDate( v ) ) {
				return v.toISOString( );
			}

			if( v instanceof Date ) {
				break;
			}

			if( Array.isArray( v ) || isPlainObject( v ) ) {
				return JSON.stringify( v );
			}

			break;
		}
	}

	// every other value: throws
	throw new TypeError( `sqlite: parameter ${pos}: unsupported value (${describe( v )})` );
}

/**
 * The kind of a refused value, for the error message (never the value itself).
 */
function describe( v: unknown ): string {
	const isNumeric = typeof v === "number" || typeof v === "bigint";
	if( isNumeric ) {
		return `${typeof v} out of range`;
	}

	if( v instanceof Date ) {
		return "invalid date";
	}

	if( typeof v === "object" ) {
		return v?.constructor?.name ?? "object";
	}

	return typeof v;
}

// ### Reading ##################################################################

type Converter = ( v: SQLOutputValue ) => unknown;

/**
 * The converter of a column from its declared type (boolean, date / datetime /
 * timestamp*, json), null if its values are returned as they are.
 */
function converterFor( declared: string ): Converter {
	const type = declared?.toLowerCase( ) ?? "";

	if( type.startsWith( "bool" ) ) {
		return v => v === null ? null : v !== 0 && v !== 0n;
	}

	const isDateType = type === "date" || type === "datetime" || type.startsWith( "timestamp" );
	if( isDateType ) {
		return v => typeof v === "string" || typeof v === "number" ? new Date( v ) : v;
	}

	if( type === "json" ) {
		return v => typeof v === "string" ? JSON.parse( v ) : v;
	}

	return null;
}

/**
 * The converters of the columns of the statement, from their declared types.
 */
function convertersOf( stmt: StatementSync ): [string, Converter][] {
	const converters: [string, Converter][] = [];

	for( const c of stmt.columns( ) ) {
		const convert = converterFor( c.type );
		if( convert ) {
			converters.push( [c.name, convert] );
		}
	}

	return converters;
}

// a prepared statement and how to read its rows
interface Prepared {
	stmt: StatementSync;				// the statement of node:sqlite
	reader: boolean;					// returns rows (select, returning...), otherwise run( ) gives the changes
	converters: [string, Converter][];	// the columns to convert, by name; read again after a compilation
}

// ### Engine ###################################################################

/**
 * The SQLite connection behind the sql functions: runs the queries, caches the
 * prepared statements and queues the queries made during a transaction.
 */
class Engine {
	readonly readOnly: boolean;						// opened read-only

	private readonly _db: DatabaseSync;				// the file
	private readonly _cache = new Map<string, Prepared>( );	// prepared statements by SQL text, least recently used first
	private readonly _cacheSize: number;			// statements kept at most
	private readonly _maxTransactionMs: number;		// default limit of a transaction, 0 = none

	// transaction running now, the queries made outside of it wait in the queue
	private _current: TransactionState = null;
	private readonly _queue: ( ( ) => void )[] = [];

	// the transaction whose callback is running: detects the use of the root handle
	// inside it, which would otherwise wait for itself forever
	private readonly _context = new AsyncLocalStorage<TransactionState>( );

	private _savepoints = 0;					// counter of the savepoint names
	private _ended: Promise<void> = null;		// end( ) called: the closing of the file
	private _compiled = false;					// set by the authorizer: SQLite compiled a statement (see _exec)

	/**
	 * Opens the file with the options; with exclusive, takes its lock now.
	 */
	constructor( path: string, options: SqliteOptions ) {
		this._cacheSize = options.cacheSize ?? DEFAULT_CACHE_SIZE;
		this._maxTransactionMs = options.maxTransactionMs ?? DEFAULT_MAX_TRANSACTION_MS;
		this.readOnly = options.readOnly ?? false;

		// the options, checked before the file is opened: throws on an invalid one
		if( !isUIntNumber( this._cacheSize ) ) {
			throw new Error( "sqlite: cacheSize must be a positive integer or 0" );
		}

		checkMaxTransactionMs( this._maxTransactionMs );

		if( options.exclusive && this.readOnly ) {
			throw new Error( "sqlite: exclusive and readOnly exclude each other" );
		}

		const { DatabaseSync, constants } = process.getBuiltinModule( "node:sqlite" );
		this._db = new DatabaseSync( path, { readOnly: this.readOnly, timeout: options.busyTimeout ?? 0 } );

		// SQLite compiles a cached statement again by itself when the schema changed
		// since its last run (a migration, a rollback, another connection): the
		// authorizer, called at each compilation, tells it to _exec, which reads its
		// columns again. it allows everything, as without an authorizer
		this._db.setAuthorizer( ( ) => {
			this._compiled = true;
			return constants.SQLITE_OK;
		} );

		// the lock is taken by a write transaction, and kept after it in this mode.
		// throws if another instance holds it
		if( options.exclusive ) {
			try {
				this._db.exec( "pragma locking_mode = exclusive; begin exclusive; commit" );
			}
			catch( e ) {
				this._db.close( );
				throw new Error( `sqlite: ${path} is used by another instance (exclusive)`, { cause: e } );
			}
		}
	}

	/**
	 * Runs a query: in its transaction (txn), or on the connection, after the
	 * transaction running now if any. Never throws: an error rejects the promise.
	 */
	run( txn: TransactionState, strings: TemplateStringsArray, values: readonly unknown[] ): Promise<Result> {
		try {
			const compiled = compile( strings, values, SQLITE_RULES );
			const text = compiled.text;
			const params = compiled.params as SQLInputValue[];

			// in a transaction: returns its result now. rejected if the transaction is over
			if( txn ) {
				if( !isActive( txn ) ) {
					throw new Error( FINISHED );
				}

				return Promise.resolve( this._exec( text, params ) );
			}

			// on the connection: rejected once ended, or from inside a transaction
			this._checkRoot( );

			// during a transaction: returns a promise, settled once the query has run
			if( this._current ) {
				return new Promise( ( resolve, reject ) => {
					this._queue.push( ( ) => {
						try {
							resolve( this._exec( text, params ) );
						}
						catch( e ) {
							reject( e );
						}
					} );
				} );
			}

			return Promise.resolve( this._exec( text, params ) );
		}
		catch( e ) {
			return Promise.reject( e );
		}
	}

	/**
	 * Runs fn in a transaction, after the one running now if any.
	 */
	begin<R>( fn: ( tx: SqliteTransaction ) => R | Promise<R>, options: BeginOptions = {} ): Promise<R> {
		const maxMs = options.maxTransactionMs ?? this._maxTransactionMs;

		// rejected once ended, from inside a transaction, or with an invalid limit
		try {
			this._checkRoot( );
			checkMaxTransactionMs( maxMs );
		}
		catch( e ) {
			return Promise.reject( e );
		}

		// started now, or queued after the transaction running now
		return new Promise<R>( ( resolve, reject ) => {
			const start = ( ) => this._transaction( fn, maxMs ).then( resolve, reject );

			if( this._current ) {
				this._queue.push( start );
			}
			else {
				start( );
			}
		} );
	}

	/**
	 * Runs fn in a savepoint of the parent transaction: released when fn resolves,
	 * rolled back to when it throws.
	 */
	savepoint<R>( parent: TransactionState, fn: ( tx: SqliteTransaction ) => R | Promise<R> ): Promise<R> {
		// rejected if the parent transaction is over, or if the savepoint cannot be made
		if( !isActive( parent ) ) {
			return Promise.reject( new Error( FINISHED ) );
		}

		const name = `__savepoint${++this._savepoints}`;
		const txn: TransactionState = { done: false, parent };

		try {
			this._db.exec( `savepoint ${name}` );
		}
		catch( e ) {
			return Promise.reject( e );
		}

		// released if fn resolves while the parent still runs, rolled back to otherwise
		const released = ( v: R ) => {
			txn.done = true;
			if( !isActive( parent ) ) {
				throw new Error( FINISHED );
			}

			this._db.exec( `release ${name}` );
			return v;
		};

		const failed = ( e: unknown ) => {
			txn.done = true;
			if( isActive( parent ) ) {
				this._db.exec( `rollback to ${name}` );
				this._db.exec( `release ${name}` );
			}

			throw e;
		};

		return this._context.run( txn, async ( ) => fn( makeSql( this, txn ) as SqliteTransaction ) ).then( released, failed );
	}

	/**
	 * Closes the file once the pending queries and transactions are done (once).
	 */
	end( ): Promise<void> {
		this._ended ??= new Promise<void>( resolve => {
			const close = ( ) => {
				this._db.close( );
				resolve( );
			};

			if( this._current ) {
				this._queue.push( close );
			}
			else {
				close( );
			}
		} );

		return this._ended;
	}

	/**
	 * Throws once ended, or from inside a running transaction (the root handle would
	 * wait for itself).
	 */
	private _checkRoot( ): void {
		if( this._ended ) {
			throw new Error( "sqlite: the database is closed" );
		}

		const inside = this._context.getStore( );
		if( inside && isActive( inside ) ) {
			throw new Error( "sqlite: inside a transaction, use its handle (tx) instead of sql" );
		}
	}

	/**
	 * Opens the transaction and runs fn in it. Must be called with no transaction
	 * running: it becomes the current one synchronously.
	 */
	private _transaction<R>( fn: ( tx: SqliteTransaction ) => R | Promise<R>, maxMs: number ): Promise<R> {
		// rejected if the transaction cannot be opened
		try {
			this._db.exec( "begin immediate" );
		}
		catch( e ) {
			return Promise.reject( e );
		}

		const txn: TransactionState = { done: false, parent: null };
		this._current = txn;

		return new Promise<R>( ( resolve, reject ) => {
			// ends the transaction (once), returns the commit error if any
			const close = ( commit: boolean ): unknown => {
				txn.done = true;
				if( timer ) {
					clearTimeout( timer );
				}

				let error: unknown = null;
				if( commit ) {
					try {
						this._db.exec( "commit" );
					}
					catch( e ) {
						error = e;
					}
				}

				// rollback asked, or a failed commit that left the transaction open
				if( this._db.isTransaction ) {
					this._db.exec( "rollback" );
				}

				// the connection is free: the waiting work runs
				this._current = null;
				this._drain( );
				return error;
			};

			const fail = ( e: unknown ) => {
				if( !txn.done ) {
					close( false );
					reject( e );
				}
			};

			const succeed = ( value: R ) => {
				if( txn.done ) {
					return;
				}

				const error = close( true );
				if( error ) {
					reject( error );
				}
				else {
					resolve( value );
				}
			};

			// too long: rolled back, the function may still run but its queries are refused
			const timer = maxMs > 0 ? setTimeout( ( ) => fail( transactionTooLong( ) ), maxMs ) : null;
			timer?.unref( );

			this._context.run( txn, async ( ) => fn( makeSql( this, txn ) as SqliteTransaction ) ).then( succeed, fail );
		} );
	}

	/**
	 * Runs the waiting work in order, until a queued transaction takes the connection.
	 */
	private _drain( ): void {
		while( !this._current && this._queue.length > 0 ) {
			const next = this._queue.shift( );
			next( );
		}
	}

	/**
	 * Runs a compiled query: its rows (converted), or the changes it made.
	 */
	private _exec( text: string, params: SQLInputValue[] ): Result {
		const p = this._prepare( text );

		// a statement without rows: returns what it changed
		if( !p.reader ) {
			const r = p.stmt.run( ...params );
			return Object.assign( [] as Row[], { count: Number( r.changes ), lastInsertRowid: r.lastInsertRowid } );
		}

		// the rows. iterate( ), not all( ): run just after a compilation, all( ) of
		// node:sqlite still builds the rows with the columns of the previous one
		this._compiled = false;
		const rows = [...p.stmt.iterate( ...params )] as Row[];

		// compiled again during the run, the schema changed: its columns may have too
		if( this._compiled ) {
			p.converters = convertersOf( p.stmt );
		}

		// the columns converted
		if( p.converters.length > 0 ) {
			for( const row of rows ) {
				for( const [name, convert] of p.converters ) {
					row[name] = convert( row[name] as SQLOutputValue );
				}
			}
		}

		return Object.assign( rows, { count: rows.length, lastInsertRowid: null } );
	}

	/**
	 * The prepared statement of the text, from the cache or prepared now.
	 */
	private _prepare( text: string ): Prepared {
		// returns it from the cache: the most recently used goes to the end
		const cached = this._cache.get( text );
		if( cached ) {
			this._cache.delete( text );
			this._cache.set( text, cached );
			return cached;
		}

		// prepared now, with the converters of its columns. throws on an SQL error
		const stmt = this._db.prepare( text );
		const p: Prepared = { stmt, reader: stmt.columns( ).length > 0, converters: convertersOf( stmt ) };

		if( this._cacheSize > 0 ) {
			dropOldest( this._cache, this._cacheSize );
			this._cache.set( text, p );
		}

		return p;
	}
}

/**
 * The error of a transaction rolled back by maxTransactionMs.
 */
function transactionTooLong( ): Error {
	return Object.assign( new Error( "sqlite: transaction too long, rolled back" ), { code: TRANSACTION_TIMEOUT_CODE } );
}

/**
 * Throws unless ms is an integer >= 0.
 */
function checkMaxTransactionMs( ms: number ): void {
	if( !isUIntNumber( ms ) ) {
		throw new Error( "sqlite: maxTransactionMs must be an integer >= 0" );
	}
}

/**
 * The sql function of the engine: the connection (txn null) or a transaction.
 */
function makeSql( engine: Engine, txn: TransactionState ): SqliteSql | SqliteTransaction {
	// a template makes a query run in txn, anything else a helper
	const sql = makeTemplateFunction( { run: ( strings, values ) => engine.run( txn, strings, values ) } );

	if( txn ) {
		const savepoint = <R>( fn: ( tx: SqliteTransaction ) => R | Promise<R> ) => engine.savepoint( txn, fn );
		return Object.assign( sql, { savepoint } ) as unknown as SqliteTransaction;
	}

	const begin = <R>( fn: ( tx: SqliteTransaction ) => R | Promise<R>, options?: BeginOptions ) => engine.begin( fn, options );
	const end = ( ) => engine.end( );
	return Object.assign( sql, { begin, end } ) as unknown as SqliteSql;
}

// ### Dialect ##################################################################

// a table name without "schema." prefix is in the main database file (a prefix names
// an attached database)
const SQLITE_DEFAULT_SCHEMA = "main";

// primary result codes that say something about the access to the database, not about
// the SQL: busy, locked, nomem, readonly, ioerr, corrupt, full, cantopen, protocol
const INFRA_ERRCODES = [5, 6, 7, 8, 10, 11, 13, 14, 15];

/**
 * What differs in SQLite, for Database and Model. Like information_schema.tables in
 * Postgres, views count as tables; the field type is the declared one (as written in
 * "create table").
 */
const SQLITE: Dialect = {
	name: "sqlite",
	defaultSchema: SQLITE_DEFAULT_SCHEMA,
	transactionalDdl: true,

	/**
	 * True if the connection was opened read-only.
	 */
	async isReadOnly( connection: DbRoot ) {
		return engines.get( connection )?.readOnly ?? false;
	},

	/**
	 * Nothing to do: the single instance is the exclusive option of the connection.
	 */
	async lockInstance( ) {
	},

	/**
	 * The migration transaction, with its own limit when given.
	 */
	async beginMigration<R>( connection: DbRoot, fn: ( db: DbTransaction ) => Promise<R>, maxTransactionMs: number ) {
		return ( connection as unknown as SqliteSql ).begin( fn as unknown as ( tx: SqliteTransaction ) => Promise<R>, { maxTransactionMs } );
	},

	/**
	 * Nothing to do: SQLite waits according to the busyTimeout of the connection.
	 */
	async setLockTimeout( ) {
	},

	/**
	 * True if the table or the view exists.
	 */
	async tableExists( db: Db, schema: string, name: string ) {
		const [r] = await db`select count(*) as n from pragma_table_list where schema = ${schema} and name = ${name}`;
		return r.n > 0;
	},

	/**
	 * True if the table has this column.
	 */
	async fieldExists( db: Db, schema: string, name: string, field: string ) {
		const [r] = await db`select count(*) as n from pragma_table_info( ${name}, ${schema} ) where name = ${field}`;
		return r.n > 0;
	},

	/**
	 * The declared type of the column, null if there is no such column.
	 */
	async fieldType( db: Db, schema: string, name: string, field: string ) {
		const [r] = await db`select type from pragma_table_info( ${name}, ${schema} ) where name = ${field}`;
		return r ? r.type : null;
	},

	/**
	 * True if the table has this index.
	 */
	async indexExists( db: Db, schema: string, name: string, index: string ) {
		const [r] = await db`select count(*) as n from pragma_index_list( ${name}, ${schema} ) where name = ${index}`;
		return r.n > 0;
	},

	writeVersion: upsertVersion,

	/**
	 * Busy, locked, I/O errors... and the transaction rolled back by maxTransactionMs.
	 */
	isInfraError( e: unknown ) {
		const code = errorCode( e );

		if( code === "ERR_SQLITE_ERROR" ) {
			// the extended result code holds the primary one in its low byte
			const primary = Number( ( e as { errcode?: unknown } ).errcode ) & 0xff;
			return INFRA_ERRCODES.includes( primary );
		}

		return code === TRANSACTION_TIMEOUT_CODE;
	},
};
