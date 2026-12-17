/**
 *     _____ __
 *    |__   /  / _
 *      /  /  /_| |_
 *     /  /\____   _|
 *    /_____|   |_|
 *
 * @file testing.ts
 * @author Etienne Cochard
 *
 * @copyright (c) 2026 R-libre ingenierie
 *
 * Use of this source code is governed by an MIT-style license
 * that can be found in the LICENSE file or at https://opensource.org/licenses/MIT.
 **/

// The conformance suites of the providers of Auth (stores.ts), declared with node:test
// (no dependency): what a UserStore or a SessionStore must do, whatever it stores in.
// Imported by tests only, never bundled in an application:
//
//   import { testSessionStore } from "@r-libre/z4js/testing";
//   testSessionStore( async ( ) => new MySessionStore( ... ) );
//
// create makes a fresh provider for each test. The suites never write SQL: they only
// go through the methods of the contracts.

import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { describe, it } from "node:test";
import type { SessionStore, StoredSession, UserStore } from "./stores";

/**
 * What testUserStore needs: a fresh store holding one user, with his login and his
 * password.
 */
export interface UserStoreFixture {
	store: UserStore;	// the provider under test
	login: string;		// of a user it holds, with a local password
	password: string;	// his password
}

// ### UserStore ################################################################

/**
 * Declares the tests of a UserStore.
 */
export function testUserStore( create: ( ) => Promise<UserStoreFixture> ) {
	describe( "UserStore", ( ) => {
		it( "verifyPassword gives the id of the user, get his identity", async ( ) => {
			const { store, login, password } = await create( );

			const id = await store.verifyPassword( login, password );
			assert.equal( typeof id, "string" );

			const identity = await store.get( id );
			assert.equal( identity.id, id );
			assert.equal( identity.login, login );
			assert.ok( Array.isArray( identity.groups ) );
		} );

		it( "verifyPassword refuses a wrong password and an unknown login", async ( ) => {
			const { store, login, password } = await create( );

			assert.equal( await store.verifyPassword( login, password + "-wrong" ), null );
			assert.equal( await store.verifyPassword( "unknown-" + randomUUID( ), password ), null );
		} );

		it( "get gives null for an unknown id", async ( ) => {
			const { store } = await create( );
			assert.equal( await store.get( "unknown-" + randomUUID( ) ), null );
		} );

		it( "groups gives each group with its id, its name and its rights", async ( ) => {
			const { store } = await create( );

			for( const group of await store.groups( ) ) {
				assert.equal( typeof group.id, "string" );
				assert.equal( typeof group.name, "string" );
				assert.ok( Array.isArray( group.rights ) );
			}
		} );

		it( "setGroups, when provided, changes the groups of the identity", async ( t ) => {
			const { store, login, password } = await create( );
			if( !store.setGroups ) {
				t.skip( "no setGroups: groups managed elsewhere" );
				return;
			}

			// every group the store knows, given to the user
			const id = await store.verifyPassword( login, password );
			const groupIds = ( await store.groups( ) ).map( g => g.id );
			await store.setGroups( id, groupIds );

			const identity = await store.get( id );
			assert.deepEqual( [...identity.groups].sort( ), [...groupIds].sort( ) );
		} );
	} );
}

// ### SessionStore #############################################################

/**
 * A random hash, as Auth stores them (SHA-256, hex).
 */
function randomHash( ): string {
	return createHash( "sha256" ).update( randomUUID( ) ).digest( "hex" );
}

/**
 * A session of the user, valid for an hour from now, with its own hashes.
 */
function newSession( userId: string, now: number, changes: Partial<StoredSession> = {} ): StoredSession {
	return {
		id: randomUUID( ),
		userId,
		created: now,
		kind: "session",
		label: null,
		accessHash: randomHash( ),
		accessExpires: now + 15 * 60_000,
		refreshHash: randomHash( ),
		refreshExpires: now + 60 * 60_000,
		previousRefreshHash: null,
		stepUpUntil: 0,
		...changes,
	};
}

/**
 * New tokens for a rotation, from now.
 */
function newTokens( now: number ) {
	return { accessHash: randomHash( ), accessExpires: now + 15 * 60_000, refreshHash: randomHash( ), refreshExpires: now + 60 * 60_000 };
}

/**
 * Declares the tests of a SessionStore.
 */
export function testSessionStore( create: ( ) => Promise<SessionStore> ) {
	describe( "SessionStore", ( ) => {
		it( "insert then byAccess gives the same session, dates in ms", async ( ) => {
			const store = await create( );
			const session = newSession( "user-1", Date.now( ) );

			await store.insert( session );
			assert.deepEqual( await store.byAccess( session.accessHash ), session );
		} );

		it( "byAccess and byRefresh give null for an unknown hash", async ( ) => {
			const store = await create( );
			assert.equal( await store.byAccess( randomHash( ) ), null );
			assert.equal( await store.byRefresh( randomHash( ) ), null );
		} );

		it( "refuses a hash already stored", async ( ) => {
			const store = await create( );
			const session = newSession( "user-1", Date.now( ) );
			await store.insert( session );

			const sameAccess = newSession( "user-2", Date.now( ), { accessHash: session.accessHash } );
			await assert.rejects( store.insert( sameAccess ) );

			const sameRefresh = newSession( "user-2", Date.now( ), { refreshHash: session.refreshHash } );
			await assert.rejects( store.insert( sameRefresh ) );
		} );

		it( "rotate replaces the tokens and keeps the replaced refresh hash as previous", async ( ) => {
			const store = await create( );
			const now = Date.now( );
			const session = newSession( "user-1", now );
			await store.insert( session );

			// rotated: found by its new tokens
			const tokens = newTokens( now );
			assert.equal( await store.rotate( session.id, session.refreshHash, tokens ), true );

			const rotated = await store.byAccess( tokens.accessHash );
			assert.equal( rotated.refreshHash, tokens.refreshHash );
			assert.equal( rotated.previousRefreshHash, session.refreshHash );
			assert.equal( await store.byAccess( session.accessHash ), null );

			// the replaced refresh token still finds the session, as previous
			const byOld = await store.byRefresh( session.refreshHash );
			assert.equal( byOld.id, session.id );
			assert.notEqual( byOld.refreshHash, session.refreshHash );
		} );

		it( "rotate refuses an expected hash that is not the current one", async ( ) => {
			const store = await create( );
			const now = Date.now( );
			const session = newSession( "user-1", now );
			await store.insert( session );

			assert.equal( await store.rotate( session.id, randomHash( ), newTokens( now ) ), false );
			assert.deepEqual( await store.byAccess( session.accessHash ), session );
		} );

		it( "rotate succeeds once under simultaneous calls", async ( ) => {
			const store = await create( );
			const now = Date.now( );
			const session = newSession( "user-1", now );
			await store.insert( session );

			const results = await Promise.all( [
				store.rotate( session.id, session.refreshHash, newTokens( now ) ),
				store.rotate( session.id, session.refreshHash, newTokens( now ) ),
			] );

			assert.equal( results.filter( r => r ).length, 1 );
		} );

		it( "setStepUp raises the session", async ( ) => {
			const store = await create( );
			const now = Date.now( );
			const session = newSession( "user-1", now );
			await store.insert( session );

			await store.setStepUp( session.id, now + 5 * 60_000 );
			const raised = await store.byAccess( session.accessHash );
			assert.equal( raised.stepUpUntil, now + 5 * 60_000 );
		} );

		it( "remove ends the session", async ( ) => {
			const store = await create( );
			const session = newSession( "user-1", Date.now( ) );
			await store.insert( session );

			await store.remove( session.id );
			assert.equal( await store.byAccess( session.accessHash ), null );
		} );

		it( "ofUser lists the sessions and keys of the user, without their hashes", async ( ) => {
			const store = await create( );
			const now = Date.now( );
			const mine = newSession( "user-1", now );
			const key = newSession( "user-1", now, { kind: "key", label: "billing", refreshHash: null, refreshExpires: null, accessExpires: null } );
			await store.insert( mine );
			await store.insert( key );
			await store.insert( newSession( "user-2", now ) );

			const listed = await store.ofUser( "user-1" );
			assert.deepEqual( listed.map( s => s.id ).sort( ), [mine.id, key.id].sort( ) );

			for( const s of listed ) {
				assert.ok( !( "accessHash" in s ) && !( "refreshHash" in s ) && !( "previousRefreshHash" in s ) );
			}
		} );

		it( "purge removes the expired sessions and keys, keeps the others", async ( ) => {
			const store = await create( );
			const now = Date.now( );

			const valid = newSession( "user-1", now );
			const expired = newSession( "user-1", now - 120 * 60_000, { refreshExpires: now - 1000 } );
			const permanentKey = newSession( "user-1", now, { kind: "key", label: "a", refreshHash: null, refreshExpires: null, accessExpires: null } );
			const expiredKey = newSession( "user-1", now, { kind: "key", label: "b", refreshHash: null, refreshExpires: null, accessExpires: now - 1000 } );

			for( const s of [valid, expired, permanentKey, expiredKey] ) {
				await store.insert( s );
			}

			await store.purge( now );

			const kept = ( await store.ofUser( "user-1" ) ).map( s => s.id ).sort( );
			assert.deepEqual( kept, [valid.id, permanentKey.id].sort( ) );
		} );
	} );
}
