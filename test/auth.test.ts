// Auth on the real server, with UserManager and SessionManager on SQLite: login, guard,
// refresh (rotation, reuse, simultaneous refreshes), logout, step-up, lockout, rights,
// setGroups, API keys, revokeUser, create.

import assert from "node:assert/strict";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { Auth, Database, EndPoints, HttpError, RouteGroup, SessionManager, UserManager } from "../src/index";
import type { Ctx, Identity } from "../src/index";
import sqlite from "../src/sqlite";
import { startServer, tempDir, testConfig } from "./helpers";

/**
 * The routes behind the guard.
 */
class ApiEP extends EndPoints {
	/**
	 * /me answers the identity, /item needs a right and a recent step-up.
	 */
	constructor( ) {
		super( );
		this.get( "/me", this.on_me, { need: null } );
		this.del( "/item", this.on_item, { need: "notes/delete", filter: Auth.stepUp } );
	}

	/**
	 * The identity of the session.
	 */
	on_me( ctx: Ctx<Identity> ) {
		ctx.json( ctx.session.user );
	}

	/**
	 * Nothing to delete: 200 once allowed.
	 */
	on_item( ctx: Ctx ) {
		ctx.ok( );
	}
}

const config = await testConfig( { rateLimit: { loginPerMinute: 100, loginFailures: 3 }, session: { maxKeysPerUser: 2 } } );

const sql = sqlite( join( tempDir( ), "test.db" ) );
after( ( ) => sql.end( ) );

// the stores of z4js, then the database
const users = new UserManager( );
const sessions = new SessionManager( );
const auth = new Auth( { config, users, sessions } );
await Database.main.open( sql );

// four accounts: an administrator, two editors, one reader
const admins = await users.addGroup( "admins", ["*"] );
const editors = await users.addGroup( "editors", ["notes/delete"] );
const readers = await users.addGroup( "readers", ["notes/read"] );
const adminId = await users.addUser( "admin", "pass-admin", [admins] );
const aliceId = await users.addUser( "alice", "pass-alice", [editors] );
await users.addUser( "bob", "pass-bob", [editors] );
const carolId = await users.addUser( "carol", "pass-carol", [readers] );

const server = await startServer( [
	RouteGroup.unprotected( "/auth" ).add( "/", auth.endPoints ),
	RouteGroup.guarded( "/api", auth ).add( "/", new ApiEP( ) ),
], config );

/**
 * POST /auth/login with the login and its password (pass-<login> by default).
 */
async function login( name: string, password = "pass-" + name ) {
	return server.call( "POST", "/auth/login", { body: { login: name, password } } );
}

/**
 * The status of GET /api/me with the access token.
 */
async function meStatus( token: string ): Promise<number> {
	const answer = await server.call( "GET", "/api/me", { token } );
	return answer.status;
}

/**
 * POST /auth/refresh with the refresh token.
 */
async function refresh( token: string ) {
	return server.call( "POST", "/auth/refresh", { body: { refresh: token } } );
}

describe( "login and guard", ( ) => {
	it( "refuses a wrong password and an unknown login alike", async ( ) => {
		const wrong = await login( "alice", "wrong" );
		assert.equal( wrong.status, 401 );

		const unknown = await login( "nobody" );
		assert.equal( unknown.status, 401 );
	} );

	it( "opens a session: the access token passes the guard, /me answers the identity", async ( ) => {
		const tokens = ( await login( "alice" ) ).body;
		const me = await server.call( "GET", "/api/me", { token: tokens.access } );

		assert.equal( me.status, 200 );
		assert.deepEqual( me.body, { id: aliceId, login: "alice", groups: [editors] } );
	} );

	it( "the guard refuses a missing or malformed token", async ( ) => {
		assert.equal( await meStatus( undefined ), 401 );
		assert.equal( await meStatus( "nope" ), 401 );
	} );

	it( "create opens a session for a user checked by other means", async ( ) => {
		const tokens = await auth.create( carolId );
		assert.equal( await meStatus( tokens.access ), 200 );
	} );
} );

describe( "refresh", ( ) => {
	it( "replaces both tokens: the old access token ends at once", async ( ) => {
		const first = ( await login( "alice" ) ).body;
		const second = await refresh( first.refresh );

		assert.equal( second.status, 200 );
		assert.equal( await meStatus( first.access ), 401 );
		assert.equal( await meStatus( second.body.access ), 200 );
	} );

	it( "a reused refresh token ends the whole session", async ( ) => {
		const first = ( await login( "alice" ) ).body;
		const second = ( await refresh( first.refresh ) ).body;

		const reused = await refresh( first.refresh );
		assert.equal( reused.status, 401 );

		const afterReuse = await refresh( second.refresh );
		assert.equal( afterReuse.status, 401 );
		assert.equal( await meStatus( second.access ), 401 );
	} );

	it( "two simultaneous refreshes with the same token: one wins, the session ends", async ( ) => {
		const first = ( await login( "alice" ) ).body;
		const answers = await Promise.all( [refresh( first.refresh ), refresh( first.refresh )] );

		// at most one pair given, and the session no longer usable
		const given = answers.filter( a => a.status === 200 );
		assert.ok( given.length <= 1 );

		for( const a of given ) {
			assert.equal( await meStatus( a.body.access ), 401 );
		}
	} );

	it( "logout ends the session", async ( ) => {
		const tokens = ( await login( "alice" ) ).body;

		const out = await server.call( "POST", "/auth/logout", { body: { refresh: tokens.refresh } } );
		assert.equal( out.status, 200 );

		const again = await refresh( tokens.refresh );
		assert.equal( again.status, 401 );
	} );
} );

describe( "step-up", ( ) => {
	it( "a sensitive route asks for it, a wrong proof is refused, the right one raises the session", async ( ) => {
		const { access: token } = ( await login( "alice" ) ).body;

		const before = await server.call( "DELETE", "/api/item", { token } );
		assert.equal( before.status, 403 );
		assert.equal( before.body.error, "step-up required" );

		const wrong = await server.call( "POST", "/auth/stepup", { token, body: { password: "wrong" } } );
		assert.equal( wrong.status, 403 );

		const right = await server.call( "POST", "/auth/stepup", { token, body: { password: "pass-alice" } } );
		assert.equal( right.status, 200 );

		const raised = await server.call( "DELETE", "/api/item", { token } );
		assert.equal( raised.status, 200 );
	} );

	it( "needs a session", async ( ) => {
		const answer = await server.call( "POST", "/auth/stepup", { body: { password: "x" } } );
		assert.equal( answer.status, 401 );
	} );
} );

describe( "lockout", ( ) => {
	it( "after loginFailures failures, the login is refused (429), even with the right password", async ( ) => {
		for( let i = 0; i < 3; i++ ) {
			const failed = await login( "bob", "wrong" );
			assert.equal( failed.status, 401 );
		}

		const blocked = await login( "bob" );
		assert.equal( blocked.status, 429 );
		assert.ok( Number( blocked.headers.get( "retry-after" ) ) > 0 );
	} );
} );

describe( "rights", ( ) => {
	it( "hasRight follows the rights of the groups", async ( ) => {
		const alice = await users.get( aliceId );
		const carol = await users.get( carolId );

		assert.equal( await auth.hasRight( alice, "notes/delete" ), true );
		assert.equal( await auth.hasRight( carol, "notes/delete" ), false );
	} );

	it( "a route refuses who lacks its right", async ( ) => {
		const { access: token } = ( await login( "carol" ) ).body;
		const answer = await server.call( "DELETE", "/api/item", { token } );
		assert.equal( answer.status, 403 );
	} );

	it( "setGroups refuses a group whose rights the actor does not hold", async ( ) => {
		const carol = await users.get( carolId );
		await assert.rejects( auth.setGroups( carol, aliceId, [editors] ), HttpError );

		const unchanged = await users.get( aliceId );
		assert.deepEqual( unchanged.groups, [editors] );
	} );

	it( "setGroups gives the groups whose every right the actor holds", async ( ) => {
		const admin = await users.get( adminId );
		await auth.setGroups( admin, carolId, [readers, editors] );

		const carol = await users.get( carolId );
		assert.deepEqual( carol.groups, [readers, editors] );
	} );
} );

describe( "API keys", ( ) => {
	it( "a key passes the guard, as an access token, and is never given back", async ( ) => {
		const key = await auth.createKey( aliceId, "billing server" );
		assert.match( key, /^z4k_[A-Za-z0-9_-]{43}$/ );
		assert.equal( await meStatus( key ), 200 );

		const [listed] = await auth.keysOf( aliceId );
		assert.equal( listed.label, "billing server" );
		assert.equal( listed.expires, null );
		assert.ok( !JSON.stringify( listed ).includes( key ) );
	} );

	it( "a key is never raised by a step-up", async ( ) => {
		const key = await auth.createKey( aliceId, "second" );

		const stepUp = await server.call( "POST", "/auth/stepup", { token: key, body: { password: "pass-alice" } } );
		assert.equal( stepUp.status, 403 );

		const sensitive = await server.call( "DELETE", "/api/item", { token: key } );
		assert.equal( sensitive.status, 403 );
	} );

	it( "above maxKeysPerUser, the creation is refused (409)", async ( ) => {
		await assert.rejects( auth.createKey( aliceId, "third" ), ( e: HttpError ) => e.code === 409 );
	} );

	it( "refuses an invalid label or an expiry already past (400)", async ( ) => {
		const isBadRequest = ( e: HttpError ) => e.code === 400;
		await assert.rejects( auth.createKey( carolId, " " ), isBadRequest );
		await assert.rejects( auth.createKey( carolId, "x".repeat( 101 ) ), isBadRequest );
		await assert.rejects( auth.createKey( carolId, "past", new Date( Date.now( ) - 1000 ) ), isBadRequest );
	} );

	it( "an expired key is refused", async ( ) => {
		const key = await auth.createKey( carolId, "short", new Date( Date.now( ) + 100 ) );
		await new Promise( r => setTimeout( r, 200 ) );
		assert.equal( await meStatus( key ), 401 );
	} );

	it( "revokeKey ends the key of the user, and tells nothing about the key of another", async ( ) => {
		const admin = await users.get( adminId );
		const [first] = await auth.keysOf( aliceId );

		await assert.rejects( auth.revokeKey( admin, carolId, first.id ), ( e: HttpError ) => e.code === 404 );

		await auth.revokeKey( admin, aliceId, first.id );
		const left = await auth.keysOf( aliceId );
		assert.ok( !left.some( k => k.id === first.id ) );
	} );
} );

describe( "revokeUser", ( ) => {
	it( "ends every session and every key of the user at once", async ( ) => {
		const first = ( await login( "carol" ) ).body;
		const second = ( await login( "carol" ) ).body;
		const key = await auth.createKey( carolId, "robot" );

		await auth.revokeUser( carolId );

		assert.equal( await meStatus( first.access ), 401 );
		assert.equal( await meStatus( second.access ), 401 );
		assert.equal( await meStatus( key ), 401 );
	} );
} );
