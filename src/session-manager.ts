/**
 *     _____ __
 *    |__   /  / _
 *      /  /  /_| |_
 *     /  /\____   _|
 *    /_____|   |_|
 *
 * @file session-manager.ts
 * @author Etienne Cochard
 *
 * @copyright (c) 2026 R-libre ingenierie
 *
 * Use of this source code is governed by an MIT-style license
 * that can be found in the LICENSE file or at https://opensource.org/licenses/MIT.
 **/

// SessionManager: the sessions (and API keys) kept by z4js, a SessionStore. It stores
// and finds; Auth decides. One class, an option chooses where:
//
//   new SessionManager( )                    // table z4_sessions of Database.main
//   new SessionManager( { database } )       // of another database
//   new SessionManager( { memory: true } )   // in memory: desktop without database, tests
//
// In a database, created before database.open like a model. Dates are stored as
// fixed-width ISO UTC text (2026-12-15T10:00:00.000Z): readable in an SQL editor, and
// their alphabetical order is their chronological order.
//
// In memory, the sessions are lost at restart, bounded by MAX_MEMORY_SESSIONS (the
// oldest dropped), and the expired ones go at each creation (Auth calls purge).

import type { Database } from "./database";
import type { Db } from "./dialect";
import { changedRows } from "./dialect";
import { Model } from "./model";
import type { RotatedTokens, SessionInfo, SessionStore, StoredSession } from "./stores";
import { dropOldest } from "./tools";

const DEFAULT_PREFIX = "z4_";
const DEFAULT_PRIORITY = 30;

// sessions kept in memory at most: above, the oldest one is dropped
const MAX_MEMORY_SESSIONS = 10_000;

/**
 * Options of a SessionManager.
 */
export interface SessionManagerOptions {
	memory?: boolean;		// in memory, not in a database
	database?: Database;	// Database.main by default; not with memory
	prefix?: string;		// of the table, "z4_" by default
	priority?: number;		// of its migration, 30 by default
}

/**
 * The session without its hashes.
 */
function infoOf( session: StoredSession ): SessionInfo {
	const { accessHash: _access, refreshHash: _refresh, previousRefreshHash: _previous, ...info } = session;
	return info;
}

/**
 * The sessions and the API keys of the application, in a database or in memory: a
 * SessionStore.
 */
export class SessionManager implements SessionStore {
	private readonly _store: SessionStore;	// where they are kept

	/**
	 * Chooses where the sessions are kept. Throws for memory with a database.
	 */
	constructor( options: SessionManagerOptions = {} ) {
		// throws on two places at once
		const isMemoryWithDatabase = !!options.memory && !!options.database;
		if( isMemoryWithDatabase ) {
			throw new Error( "SessionManager: memory and database exclude each other" );
		}

		this._store = options.memory ? new MemorySessions( ) : new SessionsModel( options );
	}

	/**
	 * See SessionStore.insert.
	 */
	insert( session: StoredSession ): Promise<void> {
		return this._store.insert( session );
	}

	/**
	 * See SessionStore.byAccess.
	 */
	byAccess( hash: string ): Promise<StoredSession> {
		return this._store.byAccess( hash );
	}

	/**
	 * See SessionStore.byRefresh.
	 */
	byRefresh( hash: string ): Promise<StoredSession> {
		return this._store.byRefresh( hash );
	}

	/**
	 * See SessionStore.rotate.
	 */
	rotate( id: string, expectedRefreshHash: string, tokens: RotatedTokens ): Promise<boolean> {
		return this._store.rotate( id, expectedRefreshHash, tokens );
	}

	/**
	 * See SessionStore.setStepUp.
	 */
	setStepUp( id: string, until: number ): Promise<void> {
		return this._store.setStepUp( id, until );
	}

	/**
	 * See SessionStore.remove.
	 */
	remove( id: string ): Promise<void> {
		return this._store.remove( id );
	}

	/**
	 * See SessionStore.ofUser.
	 */
	ofUser( userId: string ): Promise<SessionInfo[]> {
		return this._store.ofUser( userId );
	}

	/**
	 * See SessionStore.purge.
	 */
	purge( now: number ): Promise<void> {
		return this._store.purge( now );
	}
}

// ### In memory ################################################################

/**
 * The sessions in a Map, by id. Copies go in and out: nobody changes a stored session
 * by accident.
 */
class MemorySessions implements SessionStore {
	private readonly _sessions = new Map<string, StoredSession>( );	// by id, the oldest first

	/**
	 * Stores a copy. Throws if one of its hashes is already stored.
	 */
	async insert( session: StoredSession ): Promise<void> {
		// throws on a hash already used
		const hashes = [session.accessHash, session.refreshHash].filter( h => h !== null );
		const isTaken = [...this._sessions.values( )].some( s => hashes.includes( s.accessHash ) || hashes.includes( s.refreshHash ) );
		if( isTaken ) {
			throw new Error( "sessions: hash already stored" );
		}

		dropOldest( this._sessions, MAX_MEMORY_SESSIONS );
		this._sessions.set( session.id, { ...session } );
	}

	/**
	 * A copy of the session of the access hash, null if unknown.
	 */
	async byAccess( hash: string ): Promise<StoredSession> {
		return this._find( s => s.accessHash === hash );
	}

	/**
	 * A copy of the session whose current or previous refresh hash is this one, null if
	 * unknown.
	 */
	async byRefresh( hash: string ): Promise<StoredSession> {
		return this._find( s => s.refreshHash === hash || s.previousRefreshHash === hash );
	}

	/**
	 * Replaces the tokens if the refresh hash is still the expected one. Synchronous
	 * inside: two calls cannot interleave.
	 */
	async rotate( id: string, expectedRefreshHash: string, tokens: RotatedTokens ): Promise<boolean> {
		// returns false for an unknown session or another rotation that came first
		const session = this._sessions.get( id );
		const isExpected = !!session && session.refreshHash === expectedRefreshHash;
		if( !isExpected ) {
			return false;
		}

		Object.assign( session, tokens, { previousRefreshHash: expectedRefreshHash } );
		return true;
	}

	/**
	 * Raises the session until this time.
	 */
	async setStepUp( id: string, until: number ): Promise<void> {
		const session = this._sessions.get( id );
		if( session ) {
			session.stepUpUntil = until;
		}
	}

	/**
	 * Removes the session.
	 */
	async remove( id: string ): Promise<void> {
		this._sessions.delete( id );
	}

	/**
	 * The sessions of the user, without their hashes.
	 */
	async ofUser( userId: string ): Promise<SessionInfo[]> {
		const sessions = [...this._sessions.values( )].filter( s => s.userId === userId );
		return sessions.map( infoOf );
	}

	/**
	 * Removes the sessions whose refresh expired, and the expired keys.
	 */
	async purge( now: number ): Promise<void> {
		for( const [id, s] of this._sessions ) {
			if( isExpired( s, now ) ) {
				this._sessions.delete( id );
			}
		}
	}

	/**
	 * A copy of the first session that matches, null if none.
	 */
	private _find( match: ( s: StoredSession ) => boolean ): StoredSession {
		const found = [...this._sessions.values( )].find( match );
		return found ? { ...found } : null;
	}
}

/**
 * True for a session whose refresh expired, or a key whose expiry passed (a key
 * without expiry never expires).
 */
function isExpired( s: StoredSession, now: number ): boolean {
	if( s.kind === "session" ) {
		return s.refreshExpires < now;
	}

	return s.accessExpires !== null && s.accessExpires < now;
}

// ### In a database ############################################################

/**
 * A date (ms) as stored: fixed-width ISO UTC text; null stays null.
 */
function toText( ms: number ): string {
	return ms === null ? null : new Date( ms ).toISOString( );
}

/**
 * A stored date as ms; null stays null.
 */
function toMs( text: unknown ): number {
	return text === null || text === undefined ? null : Date.parse( String( text ) );
}

/**
 * The session of a row of the table.
 */
function rowToSession( r: Record<string, any> ): StoredSession {
	return {
		id: String( r.id ),
		userId: String( r.user_id ),
		created: toMs( r.created ),
		kind: r.kind === "key" ? "key" : "session",
		label: r.label ?? null,
		accessHash: String( r.access_hash ),
		accessExpires: toMs( r.access_expires ),
		refreshHash: r.refresh_hash ?? null,
		refreshExpires: toMs( r.refresh_expires ),
		previousRefreshHash: r.previous_refresh_hash ?? null,
		stepUpUntil: toMs( r.stepup_until ),
	};
}

/**
 * The table of the sessions: its migration and its queries.
 */
class SessionsModel extends Model implements SessionStore {
	private readonly _table: string;	// name of the table

	/**
	 * Registers the model in its database, before its open.
	 */
	constructor( options: SessionManagerOptions ) {
		const prefix = options.prefix ?? DEFAULT_PREFIX;
		super( `${prefix}sessions`, { priority: options.priority ?? DEFAULT_PRIORITY, database: options.database } );
		this._table = `${prefix}sessions`;
	}

	/**
	 * Creates the table and its indexes the first time. An older table of z4js
	 * (sessions, without prefix) is not copied: the users log in again.
	 */
	override async onMigrate( db: Db, version: number ): Promise<number> {
		const table = db( this._table );

		if( !await this.hasTable( db, this._table ) ) {
			await db`create table ${table} (
				id varchar( 36 ) primary key, user_id varchar( 255 ) not null, created varchar( 24 ) not null,
				kind varchar( 10 ) not null, label varchar( 100 ),
				access_hash varchar( 64 ) not null unique, access_expires varchar( 24 ),
				refresh_hash varchar( 64 ) unique, refresh_expires varchar( 24 ), previous_refresh_hash varchar( 64 ),
				stepup_until varchar( 24 ) not null )`;
		}

		// the lookups of ofUser and of a replaced refresh token
		const byUser = `${this._table}_user_id`;
		if( !await this.hasIndex( db, this._table, byUser ) ) {
			await db`create index ${db( byUser )} on ${table} ( user_id )`;
		}

		const byPrevious = `${this._table}_previous_refresh`;
		if( !await this.hasIndex( db, this._table, byPrevious ) ) {
			await db`create index ${db( byPrevious )} on ${table} ( previous_refresh_hash )`;
		}

		return Math.max( version, 1 );
	}

	/**
	 * Stores the session, every column written. Throws on a hash already stored.
	 */
	async insert( s: StoredSession ): Promise<void> {
		await this.db`insert into ${this.db( this._table )}
			( id, user_id, created, kind, label, access_hash, access_expires, refresh_hash, refresh_expires, previous_refresh_hash, stepup_until )
			values ( ${s.id}, ${s.userId}, ${toText( s.created )}, ${s.kind}, ${s.label}, ${s.accessHash}, ${toText( s.accessExpires )},
				${s.refreshHash}, ${toText( s.refreshExpires )}, ${s.previousRefreshHash}, ${toText( s.stepUpUntil )} )`;
	}

	/**
	 * The session of the access hash, null if unknown.
	 */
	async byAccess( hash: string ): Promise<StoredSession> {
		const [row] = await this.db`select * from ${this.db( this._table )} where access_hash = ${hash}`;
		return row ? rowToSession( row ) : null;
	}

	/**
	 * The session whose current or previous refresh hash is this one, null if unknown.
	 */
	async byRefresh( hash: string ): Promise<StoredSession> {
		const [row] = await this.db`select * from ${this.db( this._table )} where refresh_hash = ${hash} or previous_refresh_hash = ${hash}`;
		return row ? rowToSession( row ) : null;
	}

	/**
	 * Replaces the tokens if the refresh hash is still the expected one: the condition
	 * is in the update itself, so the database settles simultaneous calls.
	 */
	async rotate( id: string, expectedRefreshHash: string, t: RotatedTokens ): Promise<boolean> {
		const result = await this.db`update ${this.db( this._table )}
			set access_hash = ${t.accessHash}, access_expires = ${toText( t.accessExpires )},
				refresh_hash = ${t.refreshHash}, refresh_expires = ${toText( t.refreshExpires )},
				previous_refresh_hash = ${expectedRefreshHash}
			where id = ${id} and refresh_hash = ${expectedRefreshHash}`;

		return changedRows( result ) === 1;
	}

	/**
	 * Raises the session until this time.
	 */
	async setStepUp( id: string, until: number ): Promise<void> {
		await this.db`update ${this.db( this._table )} set stepup_until = ${toText( until )} where id = ${id}`;
	}

	/**
	 * Removes the session.
	 */
	async remove( id: string ): Promise<void> {
		await this.db`delete from ${this.db( this._table )} where id = ${id}`;
	}

	/**
	 * The sessions of the user, without their hashes.
	 */
	async ofUser( userId: string ): Promise<SessionInfo[]> {
		const rows = await this.db`select * from ${this.db( this._table )} where user_id = ${userId}`;
		return rows.map( r => infoOf( rowToSession( r ) ) );
	}

	/**
	 * Removes the sessions whose refresh expired, and the expired keys. ISO text compares
	 * as dates.
	 */
	async purge( now: number ): Promise<void> {
		const nowText = toText( now );
		await this.db`delete from ${this.db( this._table )}
			where ( kind = ${"session"} and refresh_expires < ${nowText} )
				or ( kind = ${"key"} and access_expires is not null and access_expires < ${nowText} )`;
	}
}
