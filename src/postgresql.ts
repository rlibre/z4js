/**
 *     _____ __
 *    |__   /  / _
 *      /  /  /_| |_
 *     /  /\____   _|
 *    /_____|   |_|
 *
 * @file postgresql.ts
 * @author Etienne Cochard
 *
 * @copyright (c) 2026 R-libre ingenierie
 *
 * Use of this source code is governed by an MIT-style license
 * that can be found in the LICENSE file or at https://opensource.org/licenses/MIT.
 **/

// Postgres access through postgres.js (optional peer dependency: only an application
// that imports this path needs it). Imported from its own path, with a default export:
//
//   import database from "@r-libre/z4js/postgresql";
//   const sql = database( config.db.url, { max: 10 } );
//   await Database.main.open( sql );
//
// postgresql( url, options ) calls postgres.js with the options of the application,
// checks the settings z4js imposes, marks the connection with the Postgres dialect and
// returns it: the real sql object of postgres.js, everything stays available
// (templates, listen / notify, cursors...).
//
// Imposed settings:
// - the session is in UTC (TimeZone);
// - TLS: none only on a loopback address or a Unix socket; whenever TLS is used, it is
//   verified (chain and host name), loopback included. Accepted: ssl true,
//   "verify-full", an object of TLS options ({ ca }...). Refused: "require", "allow",
//   "prefer" (postgres.js does not verify the certificate for them), an object with
//   rejectUnauthorized: false or checkServerIdentity.
// They are checked on sql.options, the settings postgres.js computed from the options,
// the URL (sslmode, query parameters) and the environment (PGSSL...), before any
// connection: postgres.js connects at the first query.
//
// readOnly: every session starts with default_transaction_read_only, checked by
// Database.open for a read-only database. It is only a default, which a session may
// change (set transaction read write): the real guarantee is a role without write
// grants.

import postgres from "postgres";
import type { Db, DbRoot, DbTransaction, Dialect } from "./dialect";
import { attachDialect, upsertVersion } from "./dialect";
import { errorCode, isLoopback } from "./tools";

/**
 * Options of a connection: those of postgres.js, plus readOnly.
 */
export interface PostgresqlOptions extends postgres.Options<{}> {
	readOnly?: boolean;	// every session read-only by default (see the header)
}

// the TLS modes of postgres.js that do not verify the certificate
const UNVERIFIED_MODES: readonly unknown[] = ["require", "allow", "prefer"];

/**
 * Creates the postgres.js connection, checks the settings imposed by z4js and returns
 * it, marked with the Postgres dialect. Throws on a setting refused (see the header).
 */
function postgresql( url: string, options: PostgresqlOptions = {} ): postgres.Sql {
	const { readOnly, ...settings } = options;

	// the parameters of the session imposed by z4js, over those of the application
	const connection: Partial<postgres.ConnectionParameters> = { ...settings.connection, TimeZone: "UTC" };
	if( readOnly ) {
		connection.default_transaction_read_only = true;
	}

	const sql = postgres( url, { ...settings, connection } );

	// checked on what postgres.js computed (the URL and the environment may override):
	// the connection is closed and the error thrown if a setting is refused
	try {
		checkSettings( sql.options, readOnly ?? false );
	}
	catch( e ) {
		void sql.end( );
		throw e;
	}

	return attachDialect( sql, POSTGRESQL );
}

// the only default export of z4js: every driver path exports its connection function
// by default, so that changing database changes only the path of the import
export default postgresql;

/**
 * Throws if a setting computed by postgres.js is not the one z4js imposes.
 */
function checkSettings( parsed: postgres.ParsedOptions<{}>, readOnly: boolean ): void {
	// the parameters of the session, then TLS: each throws if refused
	const params = parsed.connection;

	if( params.TimeZone !== "UTC" ) {
		throw new Error( "postgresql: the session must be in UTC (a TimeZone parameter overrides it)" );
	}

	const readOnlyKept = !readOnly || params.default_transaction_read_only === true;
	if( !readOnlyKept ) {
		throw new Error( "postgresql: readOnly is overridden by a default_transaction_read_only parameter" );
	}

	checkTls( parsed );
}

/**
 * Throws unless TLS is verified, or absent on a loopback address or a Unix socket.
 */
function checkTls( parsed: postgres.ParsedOptions<{}> ): void {
	const ssl = parsed.ssl;

	// TLS without verification: throws, everywhere
	const isOptionObject = typeof ssl === "object" && !!ssl;
	const disablesCheck = isOptionObject && ( ( ssl as { rejectUnauthorized?: unknown } ).rejectUnauthorized === false || "checkServerIdentity" in ssl );
	if( UNVERIFIED_MODES.includes( ssl ) || disablesCheck ) {
		throw new Error( "postgresql: TLS without verification of the certificate is refused (ssl: true, \"verify-full\" or { ca })" );
	}

	// no TLS: on the machine only, throws otherwise
	const isLocal = !!parsed.path || parsed.host.every( isLoopback );
	if( !ssl && !isLocal ) {
		throw new Error( "postgresql: TLS is required outside a loopback address (127.0.0.1, ::1) or a Unix socket" );
	}
}

// ### Dialect ##################################################################

// SQLSTATE prefixes and postgres.js / Node codes that say something about the access
// to the database, not about the SQL (25P04: transaction_timeout exceeded)
const INFRA_SQLSTATE_PREFIXES = ["08", "53", "57P", "55P03", "40P01", "25P04"];
const INFRA_CONNECTION_CODES = [
	"CONNECTION_CLOSED", "CONNECTION_ENDED", "CONNECTION_DESTROYED", "CONNECT_TIMEOUT",
	"ECONNRESET", "ECONNREFUSED", "ETIMEDOUT", "EPIPE"
];

// z4js keeps state in memory (sessions, rate limits, tickets, tasks, mutexes): an
// application runs as a single instance. An advisory lock taken at startup, held by a
// connection kept open for the life of the process; Postgres releases it when that
// connection ends, even on a crash. The second key is the current schema: two
// applications in two schemas of one database do not block each other. The loss of
// that connection (restart of the server...) loses the lock without notice: an
// application that cares watches it with the onclose option of postgres.js
const INSTANCE_LOCK = 0x7a346a73;	// "z4js"

/**
 * What differs in Postgres, for Database and Model. A null schema is the current one
 * of the connection (first of its search_path), where an unqualified "create table"
 * puts a table.
 */
const POSTGRESQL: Dialect = {
	name: "postgresql",
	defaultSchema: null,
	transactionalDdl: true,

	/**
	 * True if the sessions start read-only (readOnly option).
	 */
	async isReadOnly( connection: DbRoot ) {
		const [r] = await connection`select current_setting( 'default_transaction_read_only' ) as v`;
		return r.v === "on";
	},

	/**
	 * Takes the advisory lock of the single instance on a reserved connection, kept for
	 * the life of the process. Throws if another instance holds it (its connection is
	 * released).
	 */
	async lockInstance( connection: DbRoot ) {
		const db = await ( connection as unknown as postgres.Sql ).reserve( );
		const [row] = await db`select pg_try_advisory_lock( ${INSTANCE_LOCK}, hashtext( current_schema( ) ) ) as locked, current_schema( ) as schema`;

		if( !row.locked ) {
			db.release( );
			throw new Error( `another instance of the application uses this database (schema ${row.schema}): z4js runs as a single instance` );
		}
	},

	/**
	 * The migration transaction; maxTransactionMs sets transaction_timeout (Postgres 17
	 * or later; exceeded, the server ends the session: SQLSTATE 25P04).
	 */
	async beginMigration<R>( connection: DbRoot, fn: ( db: DbTransaction ) => Promise<R>, maxTransactionMs: number ) {
		return connection.begin( async ( db: DbTransaction ) => {
			if( maxTransactionMs ) {
				await db`select set_config( 'transaction_timeout', ${String( maxTransactionMs )}, true )`;
			}

			return fn( db );
		} );
	},

	/**
	 * Bounds the wait for locks until the end of the transaction.
	 */
	async setLockTimeout( db: Db, timeout: string ) {
		await db`select set_config( 'lock_timeout', ${timeout}, true )`;
	},

	/**
	 * True if the table or the view exists.
	 */
	async tableExists( db: Db, schema: string, name: string ) {
		const [r] = await db`select exists (
			select 1 from information_schema.tables where table_name = ${name} and table_schema = coalesce( ${schema}::text, current_schema( ) )
		)`;

		return r.exists;
	},

	/**
	 * True if the table has this column.
	 */
	async fieldExists( db: Db, schema: string, name: string, field: string ) {
		const [r] = await db`select exists (
			select 1 from information_schema.columns
			where table_name = ${name} and table_schema = coalesce( ${schema}::text, current_schema( ) ) and column_name = ${field}
		)`;

		return r.exists;
	},

	/**
	 * The type of the column (information_schema.columns.data_type), null if there is
	 * no such column.
	 */
	async fieldType( db: Db, schema: string, name: string, field: string ) {
		const [r] = await db`select data_type from information_schema.columns
			where table_name = ${name} and table_schema = coalesce( ${schema}::text, current_schema( ) ) and column_name = ${field}`;

		return r ? r.data_type : null;
	},

	/**
	 * True if the table has this index.
	 */
	async indexExists( db: Db, schema: string, name: string, index: string ) {
		const [r] = await db`select exists (
			select 1 from pg_indexes where schemaname = coalesce( ${schema}::text, current_schema( ) ) and tablename = ${name} and indexname = ${index}
		)`;

		return r.exists;
	},

	writeVersion: upsertVersion,

	/**
	 * Connection, resources, lock or timeout errors.
	 */
	isInfraError( e: unknown ) {
		const code = errorCode( e );
		return INFRA_CONNECTION_CODES.includes( code ) || INFRA_SQLSTATE_PREFIXES.some( p => code.startsWith( p ) );
	},
};
