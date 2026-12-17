// WebSockets behind a guard, on the real server with real sockets: the identity of the
// socket and hasRight, the refused ticket, the end of the session (logout, revokeUser,
// expired API key) that closes its sockets, the lease and its renewal, the control
// messages.

import assert from "node:assert/strict";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import WebSocket from "ws";
import { Auth, Channel, Database, RouteGroup, SessionManager, UserManager } from "../src/index";
import type { WSData, WSocket } from "../src/index";
import sqlite from "../src/sqlite";
import { startServer, tempDir, testConfig } from "./helpers";

// a lease of 300 ms: long enough to renew, short enough for a test
const LEASE_MINUTES = 0.005;

/**
 * Two endpoints: /plain without lease, /leased with one. Both tell at the opening the
 * login of the socket and whether it may delete notes, and echo the messages.
 */
class LiveChannel extends Channel {
	/**
	 * The two endpoints, reading notes.
	 */
	constructor( ) {
		super( );
		this.route( "/plain", this, { need: "notes/read" } );
		this.route( "/leased", this, { need: "notes/read", leaseMinutes: LEASE_MINUTES } );
	}

	/**
	 * Tells the identity of the socket and one of its rights.
	 */
	async onOpen( socket: WSocket ) {
		const canDelete = await socket.hasRight( "notes/delete" );
		socket.send( { user: socket.user.login, canDelete } );
	}

	/**
	 * Echoes the message.
	 */
	onMessage( socket: WSocket, data: WSData ) {
		socket.send( "echo:" + data.text );
	}
}

const config = await testConfig( );
const port = config.server.port;

const sql = sqlite( join( tempDir( ), "test.db" ) );
after( ( ) => sql.end( ) );

const users = new UserManager( );
const auth = new Auth( { config, users, sessions: new SessionManager( ) } );
await Database.main.open( sql );

// a reader and an editor
const readers = await users.addGroup( "readers", ["notes/read"] );
const editors = await users.addGroup( "editors", ["notes/read", "notes/delete"] );
const readerId = await users.addUser( "reader", "pass-reader", [readers] );
await users.addUser( "editor", "pass-editor", [editors] );

const server = await startServer( [
	RouteGroup.unprotected( "/auth" ).add( "/", auth.endPoints ),
	RouteGroup.guarded( "/api", auth ).add( "/live", new LiveChannel( ) ),
], config );

/**
 * The tokens of a login (pass-<login>).
 */
async function login( name: string ) {
	const answer = await server.call( "POST", "/auth/login", { body: { login: name, password: "pass-" + name } } );
	return answer.body;
}

/**
 * A socket opened on the endpoint with a ticket asked with the token: its first message,
 * the messages that follow, and its close.
 */
interface Connection {
	ws: WebSocket;										// the client socket
	ticket: { ticket: string, renewIn?: number };		// the answer of the ticket POST
	first: Promise<any>;								// the first message, parsed
	messages: string[];									// every message received
	closed: Promise<{ code: number, reason: string }>;	// its close
}

/**
 * Asks a ticket with the token, then opens the socket of the endpoint.
 */
async function connect( endpoint: string, token: string ): Promise<Connection> {
	// the ticket, behind the guard
	const answer = await server.call( "POST", `/api/live${endpoint}`, { token } );
	assert.equal( answer.status, 200 );

	// the socket, its messages and its close
	const ws = new WebSocket( `ws://127.0.0.1:${port}/api/live${endpoint}?ticket=${answer.body.ticket}` );
	const messages: string[] = [];
	const first = new Promise<any>( resolve => ws.once( "message", data => resolve( JSON.parse( String( data ) ) ) ) );
	ws.on( "message", data => messages.push( String( data ) ) );
	const closed = new Promise<{ code: number, reason: string }>( resolve => ws.on( "close", ( code, reason ) => resolve( { code, reason: String( reason ) } ) ) );

	return { ws, ticket: answer.body, first, messages, closed };
}

/**
 * Waits ms.
 */
function wait( ms: number ) {
	return new Promise( r => setTimeout( r, ms ) );
}

describe( "identity", ( ) => {
	it( "the socket carries the identity of its session, hasRight follows the rights", async ( ) => {
		const reader = await connect( "/plain", ( await login( "reader" ) ).access );
		assert.deepEqual( await reader.first, { user: "reader", canDelete: false } );
		reader.ws.close( );

		const editor = await connect( "/plain", ( await login( "editor" ) ).access );
		assert.deepEqual( await editor.first, { user: "editor", canDelete: true } );
		editor.ws.close( );
	} );

	it( "a refused ticket answers 401", async ( ) => {
		const ws = new WebSocket( `ws://127.0.0.1:${port}/api/live/plain?ticket=nope` );
		const error = await new Promise<Error>( resolve => ws.on( "error", resolve ) );
		assert.match( error.message, /401/ );
	} );
} );

describe( "end of the session", ( ) => {
	it( "logout closes the sockets of the session", async ( ) => {
		const tokens = await login( "reader" );
		const socket = await connect( "/plain", tokens.access );
		await socket.first;

		await server.call( "POST", "/auth/logout", { body: { refresh: tokens.refresh } } );
		assert.deepEqual( await socket.closed, { code: 1008, reason: "session ended" } );
	} );

	it( "revokeUser closes them too", async ( ) => {
		const socket = await connect( "/plain", ( await login( "reader" ) ).access );
		await socket.first;

		await auth.revokeUser( readerId );
		assert.deepEqual( await socket.closed, { code: 1008, reason: "session ended" } );
	} );

	it( "an API key that expires closes its socket", async ( ) => {
		const key = await auth.createKey( readerId, "robot", new Date( Date.now( ) + 400 ) );
		const socket = await connect( "/plain", key );
		await socket.first;

		assert.deepEqual( await socket.closed, { code: 1008, reason: "session ended" } );
	} );
} );

describe( "lease", ( ) => {
	it( "the ticket gives renewIn; without renewal, the socket closes", async ( ) => {
		const socket = await connect( "/leased", ( await login( "reader" ) ).access );
		assert.equal( typeof socket.ticket.renewIn, "number" );

		await socket.first;
		assert.deepEqual( await socket.closed, { code: 1008, reason: "lease expired" } );
	} );

	it( "renewals with the token of the session keep it open, unseen by onMessage", async ( ) => {
		const tokens = await login( "reader" );
		const socket = await connect( "/leased", tokens.access );
		await socket.first;

		// renewed every 100 ms for 600 ms: twice the lease
		for( let i = 0; i < 6; i++ ) {
			socket.ws.send( "\0z4:renew " + tokens.access );
			await wait( 100 );
		}

		assert.equal( socket.ws.readyState, WebSocket.OPEN );
		assert.ok( !socket.messages.some( m => m.startsWith( "echo:" ) ) );
		socket.ws.close( );
	} );

	it( "a renewal with the token of another session is refused", async ( ) => {
		const socket = await connect( "/leased", ( await login( "reader" ) ).access );
		await socket.first;

		const other = await login( "reader" );
		socket.ws.send( "\0z4:renew " + other.access );
		assert.deepEqual( await socket.closed, { code: 1008, reason: "renewal refused" } );
	} );

	it( "an unknown control message closes the socket", async ( ) => {
		const socket = await connect( "/plain", ( await login( "reader" ) ).access );
		await socket.first;

		socket.ws.send( "\0hello" );
		assert.deepEqual( await socket.closed, { code: 1008, reason: "invalid control message" } );
	} );

	it( "an ordinary message still reaches onMessage", async ( ) => {
		const socket = await connect( "/plain", ( await login( "reader" ) ).access );
		await socket.first;

		const echo = new Promise<string>( resolve => socket.ws.once( "message", data => resolve( String( data ) ) ) );
		socket.ws.send( "hello" );
		assert.equal( await echo, "echo:hello" );
		socket.ws.close( );
	} );
} );
