/**
 *     _____ __
 *    |__   /  / _
 *      /  /  /_| |_
 *     /  /\____   _|
 *    /_____|   |_|
 *
 * @file database.ts
 * @author Etienne Cochard
 *
 * @copyright (c) 2026 R-libre ingenierie
 *
 * Use of this source code is governed by an MIT-style license
 * that can be found in the LICENSE file or at https://opensource.org/licenses/MIT.
 **/

// A database of the application: its name, its models, its connection, its
// transaction in progress. Database.main always exists; another one is declared at
// import, like a model:
//
//   export const legacy = new Database( "legacy", { readOnly: true } );
//   ...
//   await Database.main.open( sql );     // in the main, once the models are created
//   await legacy.open( legacySql );
//
// open( connection ) puts the database in service, in this order:
// 1. reads the dialect carried by the connection (made by sqlite( ) or postgresql( )
//    of z4js); a connection already given to another database is refused;
// 2. read-only database: checks that the connection cannot write; otherwise takes the
//    lock of the single instance (z4js keeps state in memory);
// 3. migrates every model of the database in ONE transaction (not for a read-only
//    database): either every model migrates and its new version is recorded in
//    z4_versions, or nothing changes;
// 4. validates every model (onValidate), a failure makes the startup fail.
//
// check( connection ) plays the migration on the real database, then rolls it back:
// the same code path as open, so the verdict of the dry run cannot diverge from the
// real boot.
//
// Transactions: database.transaction( fn ) runs fn in a transaction of this database;
// every query of its models made from fn, at any depth, belongs to it without passing
// anything (this.db of the models). Opened inside another one, it is a savepoint of
// it. A model of another database called inside works on its own database, outside
// the transaction: a transaction across two databases does not exist.
// Nothing started in a transaction may outlive it (promise not awaited, timer): it
// would still see it, ended; this.db refuses it with a clear error.
//
// Versions: z4js keeps the version of each model in the table z4_versions of its
// database. onMigrate receives the stored one (0 the first time) and returns the new
// one. It is called at every start: the version says what was done by the code, but
// the database may have been changed by hand (dev): checking the real state
// (hasTable...) stays the rule.

import { AsyncLocalStorage } from "node:async_hooks";
import type { Db, DbRoot, DbTransaction, Dialect } from "./dialect";
import { dialectOf } from "./dialect";
import type { Model } from "./model";
import { isIntNumber, isUIntNumber } from "./tools";

const DRY_RUN_LOCK_TIMEOUT = "10s";

// the length of z4_versions.model
const MAX_MODEL_NAME = 100;

// ### Errors and options #######################################################

/**
 * A model failed to migrate: names it, the original error is the cause.
 */
export class MigrationError extends Error {
	/**
	 * Builds the error of the model, named in the message.
	 */
	constructor( readonly model: string, readonly priority: number, cause: unknown ) {
		super( `migration failed in model "${model}" (priority ${priority})`, { cause } );
		this.name = "MigrationError";
	}
}

/**
 * The model whose migration failed during a dry run, and its error.
 */
export interface MigrateFailure {
	model: string;		// name of the model
	priority: number;	// its priority
	error: unknown;		// what its migration threw
}

/**
 * Options of the migration transaction (open, check).
 */
export interface MigrateOptions {
	// postgres interval ("10s"): bounds the wait for locks during the transaction.
	// ignored by SQLite, which waits according to the busyTimeout of the connection
	lockTimeout?: string;
	// maximum duration of the migration transaction, 0 = no limit, absent = no change:
	// - SQLite: replaces the maxTransactionMs of the connection (30s by default)
	// - Postgres: transaction_timeout (Postgres 17 or later, an older server refuses it)
	maxTransactionMs?: number;
}

/**
 * Options of a database.
 */
export interface DatabaseOptions {
	// no migration (a model that defines onMigrate is refused), no versions table, no
	// lock of the single instance; open checks that the connection cannot write
	readOnly?: boolean;
}

// ### Database #################################################################

// the transaction in progress of a database. ended: its function is over; a work
// started inside and still running after (promise not awaited, timer) still sees it:
// it is refused with a clear message
interface Running {
	db: DbTransaction;	// the transaction (or savepoint)
	ended: boolean;		// its function is over
}

// thrown to cancel the transaction of a dry run, never propagated
class Rollback extends Error {
}

// the connections already given to a database, for the whole process: a second
// database on the same connection would take its lock twice (Postgres: refused, with a
// false "another instance" message)
const usedConnections = new WeakSet<object>( );

/**
 * A database of the application: its models, its connection, its transactions,
 * its migration and validation at startup.
 */
export class Database {
	// every database created, for the check of serve: declared before _main
	private static readonly _all: Database[] = [];
	private static _main: Database = null;	// created at its first use

	readonly name: string;			// unique, used in the messages
	readonly readOnly: boolean;		// see DatabaseOptions

	private readonly _models = new Map<string, Model<any>>( );			// by name, unique in the database
	private readonly _transactions = new AsyncLocalStorage<Running>( );	// the transaction in progress
	private _dialect: Dialect = null;									// of the connection, known from open or check
	private _opened = false;											// open called: no model may join anymore
	private _connection: DbRoot = null;									// given to open, set once the database is in service

	/**
	 * The main database: the one of a model that names no other.
	 */
	static get main( ): Database {
		Database._main ??= new Database( "main" );
		return Database._main;
	}

	/**
	 * The names of the databases that have models but were not opened. For serve, not
	 * for the application.
	 */
	static unopened( ): string[] {
		const unopened = Database._all.filter( d => d._models.size > 0 && !d._connection );
		return unopened.map( d => d.name );
	}

	/**
	 * Declares a database. Throws if its name is empty or already taken in the process.
	 */
	constructor( name: string, options: DatabaseOptions = {} ) {
		const taken = Database._all.some( d => d.name === name );
		if( !name || taken ) {
			throw new Error( `database "${name}": a unique, non empty name is expected` );
		}

		this.name = name;
		this.readOnly = options.readOnly ?? false;
		Database._all.push( this );
	}

	/**
	 * The dialect of the connection, known once open (or check) was called; throws
	 * before.
	 */
	get dialect( ): Dialect {
		if( !this._dialect ) {
			throw new Error( `database "${this.name}": no dialect before open` );
		}

		return this._dialect;
	}

	// ### Startup ##############################################################

	/**
	 * Puts the database in service, once per process: lock or read-only check,
	 * migration, validation (see the header).
	 */
	async open( connection: DbRoot, options: MigrateOptions = {} ): Promise<void> {
		// once: a model created after this would never be migrated. throws if already opened
		if( this._opened ) {
			throw new Error( `database "${this.name}" is already opened` );
		}

		this._opened = true;

		// the dialect carried by the connection, which no other database uses. throws if
		// the connection was not made by z4js, or is already given to another database
		const dialect = this._dialectOf( connection );
		if( usedConnections.has( connection ) ) {
			throw new Error( `database "${this.name}": this connection is already given to another database` );
		}

		usedConnections.add( connection );
		this._useDialect( dialect );

		// read-only: checked, never locked nor migrated. otherwise the lock of the single
		// instance, then the migration. throws if the connection of a read-only database
		// can write, if another instance holds the lock, if a migration fails
		if( this.readOnly ) {
			await this._checkReadOnly( connection );
		}
		else {
			await dialect.lockInstance( connection );
			await this._run( connection, false, options );
		}

		// every model checks what it needs, then the models may query. throws if a
		// validation fails
		await this._validate( connection );
		this._connection = connection;
	}

	/**
	 * Plays the migration on the real database, then cancels everything: null if all
	 * pass, otherwise the failing model and its error. Infrastructure errors
	 * (connection, lock timeout...) are thrown, not reported as a failure. Refused when
	 * the database commits create / alter table by itself (MySQL).
	 */
	async check( connection: DbRoot, options: MigrateOptions = {} ): Promise<MigrateFailure> {
		// throws if the connection was not made by z4js, or if its database commits
		// create / alter table by itself (MySQL): a dry run would really change it
		const dialect = this._dialectOf( connection );
		if( !dialect.transactionalDdl ) {
			throw new Error( `database "${this.name}": no dry run with ${dialect.name}, it commits create / alter table` );
		}

		// throws if open was called with another dialect
		this._useDialect( dialect );

		// returns null for a read-only database, which has nothing to migrate
		if( this.readOnly ) {
			return null;
		}

		return this._run( connection, true, { lockTimeout: DRY_RUN_LOCK_TIMEOUT, ...options } );
	}

	// ### Transactions #########################################################

	/**
	 * Runs fn in a transaction of this database: committed when fn resolves, rolled
	 * back when it throws. Inside another one: a savepoint of it.
	 */
	async transaction<R>( fn: ( ) => Promise<R> ): Promise<R> {
		const current = this._inProgress( );
		const run = ( tx: DbTransaction ) => this._within( tx, fn );

		// nested: returns the result of a savepoint of the transaction in progress
		if( current ) {
			return await current.savepoint( run ) as R;
		}

		// otherwise a transaction of the connection. throws before open
		if( !this._connection ) {
			throw new Error( `database "${this.name}": transaction before open` );
		}

		return await this._connection.begin( run ) as R;
	}

	// ### For the models #######################################################
	// called by Model, not by the application

	/**
	 * Registers a model, before open only (its tables would never be migrated).
	 * hasMigration: the model defines onMigrate. Called by the constructor of Model.
	 */
	register( model: Model<any>, hasMigration: boolean ): void {
		const name = model.modelName;

		// names: throws unless unique in the database and short enough for z4_versions
		if( this._models.has( name ) ) {
			throw new Error( `model "${name}" is already registered in database "${this.name}"` );
		}

		if( !name || name.length > MAX_MODEL_NAME ) {
			throw new Error( `model "${name}": 1 to ${MAX_MODEL_NAME} characters expected` );
		}

		// throws if too late, or for a migration that a read-only database will never run
		if( this._opened ) {
			throw new Error( `model "${name}" created after ${this.name}.open: create it before` );
		}

		if( this.readOnly && hasMigration ) {
			throw new Error( `model "${name}" defines onMigrate, but database "${this.name}" is read-only` );
		}

		this._models.set( name, model );
	}

	/**
	 * For the queries of a model (its this.db): the transaction in progress, else the
	 * connection. Throws before open, or if the transaction in progress is already over.
	 */
	currentDb( modelName: string ): Db {
		const db = this._inProgress( ) ?? this._connection;
		if( !db ) {
			throw new Error( `model "${modelName}": no database before ${this.name}.open` );
		}

		return db;
	}

	// ### Internals ############################################################

	/**
	 * The transaction in progress of this database, null outside of any. Throws if
	 * its function is already over.
	 */
	private _inProgress( ): DbTransaction {
		const running = this._transactions.getStore( );
		if( running?.ended ) {
			throw new Error( "transaction already ended: a work started in a transaction must not outlive it (promise not awaited, timer)" );
		}

		return running?.db ?? null;
	}

	/**
	 * Runs fn with tx as the transaction in progress of this database.
	 */
	private async _within<R>( tx: DbTransaction, fn: ( ) => Promise<R> ): Promise<R> {
		const running: Running = { db: tx, ended: false };

		try {
			return await this._transactions.run( running, fn );
		}
		finally {
			running.ended = true;
		}
	}

	/**
	 * The dialect carried by the connection; throws if it was not made by z4js.
	 */
	private _dialectOf( connection: DbRoot ): Dialect {
		const dialect = dialectOf( connection );
		if( !dialect ) {
			throw new Error( `database "${this.name}": a connection made by z4js is expected (@r-libre/z4js/sqlite, /postgresql)` );
		}

		return dialect;
	}

	/**
	 * Keeps the dialect of the database: the same for check and open, throws otherwise.
	 */
	private _useDialect( dialect: Dialect ): void {
		const changed = !!this._dialect && this._dialect !== dialect;
		if( changed ) {
			throw new Error( `database "${this.name}": ${dialect.name} after ${this._dialect.name}` );
		}

		this._dialect = dialect;
	}

	/**
	 * A read-only database needs a connection that cannot write: throws otherwise.
	 */
	private async _checkReadOnly( connection: DbRoot ): Promise<void> {
		const readOnly = await this._dialect.isReadOnly( connection );
		if( !readOnly ) {
			throw new Error( `database "${this.name}" is read-only: open its connection read-only (readOnly option)` );
		}
	}

	/**
	 * The models in their order of migration: lower priority first, equal priorities
	 * in their order of registration.
	 */
	private _ordered( ): Model<any>[] {
		// Array.prototype.sort is stable: equal priorities keep the insertion order of the Map
		return [...this._models.values( )].sort( ( a, b ) => a.priority - b.priority );
	}

	/**
	 * Validates every model; all the failures are reported at once.
	 */
	private async _validate( connection: DbRoot ): Promise<void> {
		const errors: string[] = [];

		// each model, its failure noted
		for( const model of this._ordered( ) ) {
			try {
				await model.onValidate( connection );
			}
			catch( e ) {
				const message = e instanceof Error ? e.message : "error";
				errors.push( `${model.modelName}: ${message}` );
			}
		}

		// throws with every failure
		if( errors.length > 0 ) {
			throw new Error( `database "${this.name}": validation failed:\n${errors.join( "\n" )}` );
		}
	}

	/**
	 * Migrates every model in one transaction. dryRun: rolled back at the end, the
	 * first failing model is returned instead of thrown.
	 */
	private async _run( connection: DbRoot, dryRun: boolean, options: MigrateOptions ): Promise<MigrateFailure> {
		const dialect = this._dialect;
		const models = this._ordered( );
		let failure: MigrateFailure = null;

		// throws on an invalid limit
		const maxMs = options.maxTransactionMs;
		const validMaxMs = maxMs === undefined || isUIntNumber( maxMs );
		if( !validMaxMs ) {
			throw new Error( "maxTransactionMs must be an integer >= 0" );
		}

		const migrate = ( db: DbTransaction ) => this._within( db, async ( ) => {
			// settings of the transaction, then the versions table
			if( options.lockTimeout ) {
				await dialect.setLockTimeout( db, options.lockTimeout );
			}

			const versions = await this._readVersions( db );

			// each model in order: its migration, then its new version. the first failure
			// ends the loop: thrown, or kept for a dry run
			for( const model of models ) {
				try {
					await this._migrateModel( db, model, versions.get( model.modelName ) ?? 0 );
				}
				catch( e ) {
					// access to the database: thrown, no verdict even in a dry run
					if( dialect.isInfraError( e ) ) {
						throw e;
					}

					if( !dryRun ) {
						throw new MigrationError( model.modelName, model.priority, e );
					}

					failure = { model: model.modelName, priority: model.priority, error: e };
					break;
				}
			}

			// a dry run never commits: thrown to roll back
			if( dryRun ) {
				throw new Rollback( );
			}
		} );

		// the rollback of a dry run is expected; any other error is thrown
		try {
			await dialect.beginMigration( connection, migrate, maxMs );
		}
		catch( e ) {
			if( !( e instanceof Rollback ) ) {
				throw e;
			}
		}

		return failure;
	}

	/**
	 * Migrates one model from its stored version, and records the new one if it
	 * changed.
	 */
	private async _migrateModel( db: DbTransaction, model: Model<any>, current: number ): Promise<void> {
		// its migration; throws if it fails, or if the version it returns is invalid
		const next = await model.onMigrate( db, current );

		const validNext = isIntNumber( next ) && next >= current;
		if( !validNext ) {
			throw new Error( `onMigrate must return an integer >= the current version (${current})` );
		}

		// recorded only when it changed
		if( next !== current ) {
			await this._dialect.writeVersion( db, model.modelName, next );
		}
	}

	/**
	 * The version of each model, from z4_versions, created if missing (inside the
	 * migration transaction: a dry run leaves nothing). The table of older versions of
	 * z4js, __versions, is renamed.
	 */
	private async _readVersions( db: Db ): Promise<Map<string, number>> {
		const dialect = this._dialect;
		const schema = dialect.defaultSchema;

		// table names are written in the SQL text (a table name cannot be a parameter),
		// without schema prefix: they go in the default one of the connection
		const hasOld = await dialect.tableExists( db, schema, "__versions" );
		const hasNew = await dialect.tableExists( db, schema, "z4_versions" );
		if( hasOld && !hasNew ) {
			await db`alter table __versions rename to z4_versions`;
		}

		// varchar( 100 ): MAX_MODEL_NAME (a size cannot be a parameter either)
		await db`create table if not exists z4_versions ( model varchar( 100 ) primary key, version integer not null )`;

		const rows = await db`select model, version from z4_versions`;
		return new Map( rows.map( r => [r.model as string, Number( r.version )] ) );
	}
}
