/**
 *     _____ __
 *    |__   /  / _
 *      /  /  /_| |_
 *     /  /\____   _|
 *    /_____|   |_|
 *
 * @file mysql.ts
 * @author Etienne Cochard
 *
 * @copyright (c) 2026 R-libre ingenierie
 *
 * Use of this source code is governed by an MIT-style license
 * that can be found in the LICENSE file or at https://opensource.org/licenses/MIT.
 **/

// MySQL and MariaDB access, with a client of z4js (no dependency): the same protocol
// for both, one client and one dialect. A secondary target, reduced to what z4js needs
// (mysql/connection.ts). Imported from its own path, with a default export:
//
//   import database from "@r-libre/z4js/mysql";
//   const sql = database( "mysql://app@db.example.com/shop", { password: config.db.password, ca } );
//   await Database.main.open( sql );
//
// Written in the same tagged template style as the SQLite of z4js (sql-template.ts):
// templates, identifiers (backticks), helpers, begin, savepoint, end. Values are always
// bound to prepared statements, cached per connection.
//
// Settings, checked when the connection is created:
// - the password only by the option password (from a secret of the configuration),
//   never in the URL, and no option in the URL either;
// - TLS required outside a loopback address (127.0.0.0/8, ::1; a name such as localhost
//   is not one), optional on loopback (option tls); whenever TLS is used, it is
//   verified: chain and host name (option ca for an authority of its own);
// - the session is in UTC; option readOnly: every connection of the pool read-only.
//
// A pool of connections (option max). A transaction holds one connection until its end;
// using the root sql inside it throws instead of waiting for a free connection.
//
// MySQL commits each create / alter table by itself: a migration is not atomic (the
// migrations of z4js inspect the real state and can be played again), and
// Database.check is refused. MySQL only limits a statement: maxTransactionMs is refused.

import { AsyncLocalStorage } from "node:async_hooks";
import type { Db, DbRoot, DbTransaction, Dialect } from "./dialect";
import { attachDialect } from "./dialect";
import { Connection, MysqlError } from "./mysql/connection";
import type { ConnectionOptions } from "./mysql/connection";
import { checkZone, toMysql } from "./mysql/values";
import { compile, isActive, makeTemplateFunction } from "./sql-template";
import type { Helper, Query, Result, Row, TemplateRules, TransactionState } from "./sql-template";
import { errorCode, isLoopback, isUIntNumber } from "./tools";

export { MysqlError } from "./mysql/connection";
export { Helper, Query } from "./sql-template";
export type { Result, ResultMeta, Row } from "./sql-template";

const DEFAULT_PORT = 3306;
const DEFAULT_MAX = 10;
const DEFAULT_CONNECT_TIMEOUT_MS = 10_000;

// an idle connection of the pool is closed after that, ms
const IDLE_MS = 5 * 60_000;

// collation ids sent at the greeting: utf8mb4_general_ci (known by MySQL and MariaDB),
// latin1_swedish_ci for legacyUtf8Latin1
const UTF8MB4 = 45;
const LATIN1 = 8;

const FINISHED = "mysql: the transaction is finished";

// ### Types ####################################################################

/**
 * Options of a connection (see the header).
 */
export interface MysqlOptions {
	password?: string;			// from a secret of the configuration, never in the URL
	max?: number;				// connections of the pool, 10 by default
	tls?: boolean;				// required (true) outside loopback; on loopback false by default
	ca?: string;				// PEM of a certificate authority of its own (the ca.pem of MySQL...)
	readOnly?: boolean;			// every connection read-only: required by a read-only Database
	datetimeZone?: string;		// IANA zone of the DATETIME columns, "UTC" by default
	tinyIntBoolean?: boolean;	// TINYINT(1) read as a boolean, true by default
	// an old database whose application stored UTF-8 bytes in latin1 columns: latin1 is
	// declared to the server and UTF-8 is decoded here, for reads and writes
	legacyUtf8Latin1?: boolean;
	connectTimeoutMs?: number;	// opening of a connection, 10 s by default
}

/**
 * What both the connection and a transaction offer: what a model sees (Model<MysqlDb>).
 */
export interface MysqlDb {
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
 * The connection (a pool): opens the transactions, closes the pool.
 */
export interface MysqlSql extends MysqlDb {
	/**
	 * Runs fn in a transaction: committed when it resolves, rolled back when it throws.
	 */
	begin<R>( fn: ( tx: MysqlTransaction ) => R | Promise<R> ): Promise<R>;

	/**
	 * Closes the pool: idle connections now, busy ones once released.
	 */
	end( ): Promise<void>;
}

/**
 * A transaction in progress, on one connection.
 */
export interface MysqlTransaction extends MysqlDb {
	/**
	 * Runs fn in a savepoint of this transaction, rolled back to it if fn throws.
	 */
	savepoint<R>( fn: ( tx: MysqlTransaction ) => R | Promise<R> ): Promise<R>;
}

// a connection of the pool
interface Pooled {
	connection: Connection;			// to the server, with its prepared statements
	idleTimer: NodeJS.Timeout;		// closes it when idle too long, null while used
}

// a transaction or a savepoint, on the connection it holds
interface MysqlTransactionState extends TransactionState {
	pooled: Pooled;		// the connection of the transaction
}

// how MySQL compiles a template (sql-template.ts)
const MYSQL_RULES: TemplateRules = { name: "mysql", quote: "`", convert: toMysql };

// the engine of each connection made here: the dialect reads its options and its lock
const engines = new WeakMap<object, Engine>( );

/**
 * Creates the pool of connections (none is opened before the first query) and returns
 * it, marked with the MySQL dialect. Throws on a setting refused (see the header).
 */
function mysql( url: string, options: MysqlOptions = {} ): MysqlSql {
	const settings = settingsOf( url, options );
	const max = options.max ?? DEFAULT_MAX;
	const isValidMax = isUIntNumber( max ) && max > 0;
	if( !isValidMax ) {
		throw new Error( "mysql: max must be an integer > 0" );
	}

	const engine = new Engine( settings, max, options.readOnly ?? false );
	const sql = makeSql( engine, null ) as MysqlSql;

	engines.set( sql, engine );
	return attachDialect( sql, MYSQL );
}

// the only default export of z4js: every driver path exports its connection function
// by default, so that changing database changes only the path of the import
export default mysql;

/**
 * The settings of the connections, from the URL and the options. Throws on a password
 * or an option in the URL, a missing user or database, no TLS outside loopback, an
 * unknown zone.
 */
function settingsOf( url: string, options: MysqlOptions ): ConnectionOptions {
	// the URL: mysql://user@host:port/database, nothing else
	const parsed = new URL( url );
	if( parsed.protocol !== "mysql:" ) {
		throw new Error( "mysql: a mysql:// URL is expected" );
	}

	if( parsed.password ) {
		throw new Error( "mysql: a password in the URL is refused, give it with the option password" );
	}

	if( parsed.search ) {
		throw new Error( "mysql: options in the URL are refused, give them as options" );
	}

	const host = parsed.hostname.replace( /^\[(.*)\]$/, "$1" );
	const user = decodeURIComponent( parsed.username );
	const database = decodeURIComponent( parsed.pathname.slice( 1 ) );
	const hasAll = !!host && !!user && !!database;
	if( !hasAll ) {
		throw new Error( "mysql: the URL must give a user, a host and a database (mysql://user@host/database)" );
	}

	// TLS: required outside loopback
	const tls = options.tls ?? !isLoopback( host );
	if( !tls && !isLoopback( host ) ) {
		throw new Error( "mysql: TLS is required outside a loopback address (127.0.0.1, ::1)" );
	}

	// the zone of the DATETIME columns: throws when Intl does not know it
	const zone = options.datetimeZone ?? "UTC";
	try {
		checkZone( zone );
	}
	catch {
		throw new Error( `mysql: unknown datetimeZone ${zone}` );
	}

	return {
		host,
		port: parsed.port ? Number( parsed.port ) : DEFAULT_PORT,
		user,
		password: options.password ?? "",
		database,
		tls,
		ca: options.ca ?? null,
		charset: options.legacyUtf8Latin1 ? LATIN1 : UTF8MB4,
		connectTimeoutMs: options.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS,
		values: { zone, tinyIntBoolean: options.tinyIntBoolean ?? true },
	};
}

// ### Engine ###################################################################

/**
 * The pool behind the sql functions: opens, lends and closes the connections, runs the
 * queries on prepared statements, the transactions and the savepoints.
 */
class Engine {
	private readonly _idle: Pooled[] = [];		// free connections, the last used at the end
	private readonly _waiting: { resolve: ( p: Pooled ) => void, reject: ( e: Error ) => void }[] = [];	// queries waiting for a connection
	private readonly _reserved = new Set<Connection>( );	// out of the pool: the lock of the single instance
	private _count = 0;							// connections of the pool, open or opening
	private _ended = false;						// end( ) called
	private _savepoints = 0;					// counter of the savepoint names

	// the transaction whose callback is running: detects the use of the root handle
	// inside it, which could wait for a free connection forever
	private readonly _context = new AsyncLocalStorage<MysqlTransactionState>( );

	/**
	 * A pool of max connections with these settings.
	 */
	constructor(
		private readonly _settings: ConnectionOptions,	// of every connection
		private readonly _max: number,					// connections at most
		readonly readOnly: boolean						// every connection read-only
	) {
	}

	/**
	 * Runs a query: in its transaction (txn), or on a connection of the pool.
	 */
	async run( txn: MysqlTransactionState, strings: TemplateStringsArray, values: readonly unknown[] ): Promise<Result> {
		// throws on a helper or a value refused
		const { text, params } = compile( strings, values, MYSQL_RULES );

		// in a transaction: on its connection, if it still runs when the query starts
		if( txn ) {
			return this._exec( txn.pooled.connection, text, params, ( ) => isActive( txn ) );
		}

		// on the pool: throws once ended, or from inside a transaction
		this._checkRoot( );

		const pooled = await this._acquire( );
		try {
			return await this._exec( pooled.connection, text, params );
		}
		finally {
			this._release( pooled );
		}
	}

	/**
	 * Runs fn in a transaction on one connection: committed when it resolves, rolled
	 * back when it throws.
	 */
	async begin<R>( fn: ( tx: MysqlTransaction ) => R | Promise<R> ): Promise<R> {
		// throws once ended, or from inside a transaction
		this._checkRoot( );

		const pooled = await this._acquire( );
		const txn: MysqlTransactionState = { done: false, parent: null, pooled };

		try {
			await pooled.connection.query( "start transaction" );

			// committed when fn resolves; rolled back (as far as possible) when it throws
			try {
				const result = await this._context.run( txn, async ( ) => fn( makeSql( this, txn ) as MysqlTransaction ) );
				txn.done = true;
				await pooled.connection.query( "commit" );
				return result;
			}
			catch( e ) {
				txn.done = true;

				// a connection whose rollback failed may still be in the transaction: closed,
				// so that the pool drops it. the error of fn is kept
				await pooled.connection.query( "rollback" ).catch( ( ) => pooled.connection.quit( ) );
				throw e;
			}
		}
		finally {
			this._release( pooled );
		}
	}

	/**
	 * Runs fn in a savepoint of the parent transaction: released when fn resolves,
	 * rolled back to when it throws.
	 */
	async savepoint<R>( parent: MysqlTransactionState, fn: ( tx: MysqlTransaction ) => R | Promise<R> ): Promise<R> {
		const name = `z4sp${++this._savepoints}`;
		const connection = parent.pooled.connection;
		const txn: MysqlTransactionState = { done: false, parent, pooled: parent.pooled };

		// each statement of the savepoint runs only while the parent transaction still
		// runs, checked when it starts: throws otherwise
		const isParentLive = ( ) => isActive( parent );
		if( !await connection.query( `savepoint ${name}`, isParentLive ) ) {
			throw new Error( FINISHED );
		}

		// released if fn resolves while the parent still runs, rolled back to otherwise
		try {
			const result = await this._context.run( txn, async ( ) => fn( makeSql( this, txn ) as MysqlTransaction ) );
			txn.done = true;
			if( !await connection.query( `release savepoint ${name}`, isParentLive ) ) {
				throw new Error( FINISHED );
			}

			return result;
		}
		catch( e ) {
			txn.done = true;

			// a closed connection lost the whole transaction: the error of fn is kept
			if( connection.isOpen ) {
				await connection.query( `rollback to savepoint ${name}`, isParentLive );
				await connection.query( `release savepoint ${name}`, isParentLive );
			}

			throw e;
		}
	}

	/**
	 * Takes the lock of the single instance (GET_LOCK, per database) on a connection out
	 * of the pool, kept for the life of the process. Throws when another instance holds
	 * it.
	 */
	async lockInstance( ): Promise<void> {
		const connection = await this._open( );
		this._reserved.add( connection );

		// the name: z4js and the database (64 characters at most)
		const result = await this._exec( connection, "select get_lock( concat( 'z4js:', left( database( ), 59 ) ), 0 ) as locked, database( ) as name", [] );
		const [row] = result;

		if( row.locked !== 1 ) {
			this._reserved.delete( connection );
			await connection.quit( );
			throw new Error( `another instance of the application uses this database (${row.name}): z4js runs as a single instance` );
		}
	}

	/**
	 * Closes the pool: idle connections and the lock now, busy ones once released;
	 * waiting queries are refused.
	 */
	async end( ): Promise<void> {
		this._ended = true;

		for( const w of this._waiting.splice( 0 ) ) {
			w.reject( new Error( "mysql: the pool is closed" ) );
		}

		const idle = this._idle.splice( 0 );
		const reserved = [...this._reserved];
		this._reserved.clear( );

		for( const p of idle ) {
			clearTimeout( p.idleTimer );
			this._count--;
		}

		await Promise.all( [...idle.map( p => p.connection.quit( ) ), ...reserved.map( unlockAndQuit )] );
	}

	// ### Internals ############################################################

	/**
	 * Throws once ended, or from inside a running transaction (the root handle could wait
	 * for a free connection forever).
	 */
	private _checkRoot( ): void {
		if( this._ended ) {
			throw new Error( "mysql: the pool is closed" );
		}

		const inside = this._context.getStore( );
		if( inside && isActive( inside ) ) {
			throw new Error( "mysql: inside a transaction, use its handle (tx) instead of sql" );
		}
	}

	/**
	 * Runs a compiled query on a connection: its rows, or what it changed. isLive, when
	 * given, is asked when the query starts on the connection: false throws (the
	 * transaction is over).
	 */
	private async _exec( connection: Connection, text: string, params: unknown[], isLive: ( ) => boolean = null ): Promise<Result> {
		// throws when refused by isLive
		const execution = await connection.run( text, params, isLive );
		if( !execution ) {
			throw new Error( FINISHED );
		}

		const count = execution.rows.length || execution.affected;
		return Object.assign( execution.rows, { count, lastInsertRowid: execution.insertId } );
	}

	/**
	 * A connection of the pool: an idle one, a new one below max, or the next one
	 * released. Rejected once ended, or when a new connection fails to open.
	 */
	private _acquire( ): Promise<Pooled> {
		if( this._ended ) {
			return Promise.reject( new Error( "mysql: the pool is closed" ) );
		}

		return new Promise( ( resolve, reject ) => {
			this._waiting.push( { resolve, reject } );
			this._dispatch( );
		} );
	}

	/**
	 * Gives connections to the waiting queries: idle ones first, then new ones below max.
	 */
	private _dispatch( ) {
		while( this._waiting.length > 0 ) {
			// an idle connection, if it is still open
			const idle = this._idle.pop( );
			if( idle ) {
				clearTimeout( idle.idleTimer );
				idle.idleTimer = null;

				if( !idle.connection.isOpen ) {
					this._count--;
					continue;
				}

				this._waiting.shift( ).resolve( idle );
				continue;
			}

			// returns when the pool is full: the next release dispatches again
			if( this._count >= this._max ) {
				return;
			}

			// a new connection for the first waiting query; its failure goes to that query
			const waiter = this._waiting.shift( );
			this._count++;
			this._open( ).then(
				connection => waiter.resolve( { connection, idleTimer: null } ),
				e => {
					this._count--;
					waiter.reject( e );
					this._dispatch( );
				}
			);
		}
	}

	/**
	 * Gives a connection back: kept idle (closed after IDLE_MS), or dropped when lost or
	 * once the pool is closed.
	 */
	private _release( pooled: Pooled ) {
		// dropped: lost, or the pool closed
		const isKept = !this._ended && pooled.connection.isOpen;
		if( !isKept ) {
			this._count--;
			void pooled.connection.quit( );
			this._dispatch( );
			return;
		}

		// idle, closed after IDLE_MS
		pooled.idleTimer = setTimeout( ( ) => {
			const i = this._idle.indexOf( pooled );
			if( i >= 0 ) {
				this._idle.splice( i, 1 );
				this._count--;
				void pooled.connection.quit( );
			}
		}, IDLE_MS );

		pooled.idleTimer.unref( );
		this._idle.push( pooled );
		this._dispatch( );
	}

	/**
	 * Opens a connection and sets its session: UTC, read-only if asked.
	 */
	private async _open( ): Promise<Connection> {
		const connection = await Connection.open( this._settings );

		try {
			await connection.query( "set time_zone = '+00:00'" );
			if( this.readOnly ) {
				await connection.query( "set session transaction read only" );
			}

			return connection;
		}
		catch( e ) {
			await connection.quit( );
			throw e;
		}
	}
}

/**
 * The sql function of the engine: the pool (txn null) or a transaction.
 */
function makeSql( engine: Engine, txn: MysqlTransactionState ): MysqlSql | MysqlTransaction {
	// a template makes a query run in txn, anything else a helper
	const sql = makeTemplateFunction( { run: ( strings, values ) => engine.run( txn, strings, values ) } );

	if( txn ) {
		const savepoint = <R>( fn: ( tx: MysqlTransaction ) => R | Promise<R> ) => engine.savepoint( txn, fn );
		return Object.assign( sql, { savepoint } ) as unknown as MysqlTransaction;
	}

	const begin = <R>( fn: ( tx: MysqlTransaction ) => R | Promise<R> ) => engine.begin( fn );
	const end = ( ) => engine.end( );
	return Object.assign( sql, { begin, end } ) as unknown as MysqlSql;
}

/**
 * Releases the lock of the single instance, then closes its connection. Released
 * first: the server frees the lock of a closed connection only once it notices the
 * disconnection, maybe after a new instance asked for it (seen with MariaDB).
 */
async function unlockAndQuit( connection: Connection ): Promise<void> {
	// ignored when the connection is lost: the lock went with it
	await connection.query( "do release_all_locks( )" ).catch( ( ) => { } );
	await connection.quit( );
}

// ### Dialect ##################################################################

// errors that say something about the access to the database, not about the SQL:
// connection lost, too many connections, lock wait timeout, deadlock, interrupted
const INFRA_CODES = ["CONNECTION_CLOSED", "CONNECTION_ENDED", "CONNECT_TIMEOUT", "ECONNRESET", "ECONNREFUSED", "ETIMEDOUT", "EPIPE"];
const INFRA_ERRNOS = [1040, 1053, 1205, 1213, 1317, 3024];

/**
 * The seconds of a lock timeout given as "10s"; throws for another form.
 */
function lockSeconds( timeout: string ): number {
	const m = /^(\d+)s$/.exec( timeout );
	if( !m ) {
		throw new Error( `mysql: lockTimeout "${timeout}": seconds expected ("10s")` );
	}

	return Number( m[1] );
}

/**
 * What differs in MySQL and MariaDB, for Database and Model. A null schema is the
 * default database of the connection (database( )).
 */
const MYSQL: Dialect = {
	name: "mysql",
	defaultSchema: null,
	transactionalDdl: false,

	/**
	 * True if the connections are opened read-only.
	 */
	async isReadOnly( connection: DbRoot ) {
		return engines.get( connection )?.readOnly ?? false;
	},

	/**
	 * Takes GET_LOCK on a connection out of the pool, kept for the life of the process.
	 * Throws if another instance holds it.
	 */
	async lockInstance( connection: DbRoot ) {
		await engines.get( connection ).lockInstance( );
	},

	/**
	 * The migration transaction. Throws for maxTransactionMs: MySQL only limits a
	 * statement.
	 */
	async beginMigration<R>( connection: DbRoot, fn: ( db: DbTransaction ) => Promise<R>, maxTransactionMs: number ) {
		if( maxTransactionMs ) {
			throw new Error( "mysql: maxTransactionMs is not supported (MySQL only limits a statement)" );
		}

		return ( connection as unknown as MysqlSql ).begin( fn as unknown as ( tx: MysqlTransaction ) => Promise<R> );
	},

	/**
	 * Bounds the wait for row locks (innodb_lock_wait_timeout, for the session).
	 */
	async setLockTimeout( db: Db, timeout: string ) {
		await db`set session innodb_lock_wait_timeout = ${lockSeconds( timeout )}`;
	},

	/**
	 * True if the table or the view exists.
	 */
	async tableExists( db: Db, schema: string, name: string ) {
		const [r] = await db`select count(*) as n from information_schema.tables where table_schema = coalesce( ${schema}, database( ) ) and table_name = ${name}`;
		return r.n > 0;
	},

	/**
	 * True if the table has this column.
	 */
	async fieldExists( db: Db, schema: string, name: string, field: string ) {
		const [r] = await db`select count(*) as n from information_schema.columns
			where table_schema = coalesce( ${schema}, database( ) ) and table_name = ${name} and column_name = ${field}`;

		return r.n > 0;
	},

	/**
	 * The type of the column (information_schema.columns.data_type), null if there is no
	 * such column.
	 */
	async fieldType( db: Db, schema: string, name: string, field: string ) {
		const [r] = await db`select data_type as data_type from information_schema.columns
			where table_schema = coalesce( ${schema}, database( ) ) and table_name = ${name} and column_name = ${field}`;

		return r ? String( r.data_type ).toLowerCase( ) : null;
	},

	/**
	 * True if the table has this index.
	 */
	async indexExists( db: Db, schema: string, name: string, index: string ) {
		const [r] = await db`select count(*) as n from information_schema.statistics
			where table_schema = coalesce( ${schema}, database( ) ) and table_name = ${name} and index_name = ${index}`;

		return r.n > 0;
	},

	/**
	 * Records the version of a model: insert, or update on the duplicate key.
	 */
	async writeVersion( db: Db, model: string, version: number ) {
		await db`insert into z4_versions ( model, version ) values ( ${model}, ${version} ) on duplicate key update version = ${version}`;
	},

	/**
	 * Connection lost, too many connections, lock wait timeout, deadlock, interrupted.
	 */
	isInfraError( e: unknown ) {
		const errno = e instanceof MysqlError ? e.errno : 0;
		return INFRA_CODES.includes( errorCode( e ) ) || INFRA_ERRNOS.includes( errno );
	},
};
