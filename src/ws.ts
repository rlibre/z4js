/**
 *     _____ __
 *    |__   /  / _
 *      /  /  /_| |_
 *     /  /\____   _|
 *    /_____|   |_|
 *
 * @file ws.ts
 * @author Etienne Cochard
 *
 * @copyright (c) 2026 R-libre ingenierie
 *
 * Use of this source code is governed by an MIT-style license
 * that can be found in the LICENSE file or at https://opensource.org/licenses/MIT.
 **/

// WebSocket endpoints.
//
// A Channel notes its endpoints (path + handler), like an EndPoints object: it touches
// neither the HTTP server nor the configuration. It is added to a RouteGroup, and the
// group decides the protection:
//
// - guarded group: the socket opens only with a one-time ticket. A browser cannot send
//   an Authorization header when it opens a WebSocket, so the client first asks for a
//   ticket with a POST on the same path (behind the guard of the group, so with a valid
//   session), then opens the socket with ?ticket=... within 1 second. The ticket is bound
//   to the endpoint and to the session, and destroyed at its first use. A refused
//   ticket is logged (auth.ticket.refused).
// - unprotected group: no ticket, the socket has no user.
//
// Each endpoint declares its need, as an HTTP route (required, null for no right). In a
// guarded group it is checked by the POST that gives the ticket: no right, no ticket,
// no socket.
//
// A socket keeps its identity for its whole life: its user and its session. The end of
// the session closes it (1008 "session ended"): logout, revokeUser, reused refresh
// token, eviction, revokeKey, and its expiry (see auth.ts). Without a lease, the rights
// are checked at the opening only; socket.hasRight checks a right at the time of a send.
//
// Lease (option leaseMinutes): the socket must be renewed before its end, or it is
// closed (1008 "lease expired"). The answer of the ticket POST gives renewIn (half the
// lease, in seconds). The client renews by a control message on the socket:
// "\0z4:renew <token>", with the current access token of the session (or the API key).
// z4js checks the session, the identity and the rights of the need of the route (a need
// function only at the opening), updates socket.user, and extends the lease; a refusal
// closes (1008 "renewal refused"). Text messages starting with \0 are reserved to z4js
// and never reach onMessage: anything else than a known command closes (1008 "invalid
// control message"). Binary messages are never inspected.
//
// There is no Origin check: z4js has no cookie, and a ticket can only be obtained with
// the Authorization header, which a page of another site cannot send for the user.
//
// Every upgrade goes through one listener (ws in noServer mode), see createUpgradeHandler.
// The messages of one socket are handled one after the other, in order.

import { randomBytes } from "node:crypto";
import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import { WebSocketServer } from "ws";
import type { RawData, WebSocket } from "ws";
import type { Auth } from "./auth";
import type { RouteGroup } from "./endpoints";
import { HttpError, statusText } from "./http-error";
import { Logger, SecurityLog } from "./logger";
import { checkFixedPath, routeKey, RouteList } from "./paths";
import { checkNeed } from "./rights";
import type { Need } from "./rights";
import type { Identity, Session } from "./stores";
import { isArray, isFunction, isNumber, isString, isUIntNumber } from "./tools";

// largest message by default, bytes
const DEFAULT_MAX_PAYLOAD = 64 * 1024;

// time between two pings by default, ms
const DEFAULT_PING_MS = 30_000;

// lifetime of a ticket, ms
const TICKET_TTL_MS = 1000;

// above that, ticket requests are refused (503): bounds the memory under a flood
const MAX_TICKETS = 10_000;

// messages waiting for their turn on one socket: above that, the socket is closed
const MAX_PENDING = 100;

// the control messages of z4js: a text frame starting with \0, then this prefix
const CONTROL_MARK = 0;
const CONTROL_PREFIX = "\0z4:";

// the code of every close decided by z4js about the access (policy violation)
const POLICY_CLOSE = 1008;

// handles one message of a socket
export type WSMessageHandler = ( socket: WSocket, data: WSData ) => unknown;

/**
 * The handler of an endpoint: its methods are called on the object itself.
 */
export interface WSHandler {
	/**
	 * Called once the socket is open, before its first message.
	 */
	onOpen?( socket: WSocket ): unknown;

	onMessage: WSMessageHandler;	// required: called for each message, in order

	/**
	 * Called once the socket is closed, with its close code.
	 */
	onClose?( socket: WSocket, code: number ): unknown;
}

/**
 * The options of an endpoint.
 */
export interface WSOptions {
	// required, as for an HTTP route: checked before the ticket is given (see the header)
	need: Need;
	// bytes: a larger message closes the socket (1009)
	maxPayload?: number;
	// a positive number of minutes: the socket must be renewed within it (see the
	// header). Absent: no lease, the access is checked at the opening only
	leaseMinutes?: number;
}

/**
 * An endpoint noted by a Channel.
 */
export interface WSRouteDef {
	readonly path: string;			// path inside the channel, without parameter
	readonly handler: WSHandler;	// its methods are called on that object
	readonly need: Need;			// the rights needed, null for none
	readonly maxPayload: number;	// bytes: a larger message closes the socket (1009)
	readonly leaseMs: number;		// the lease, ms; 0: none
}

/**
 * Base class of the WebSocket channels: notes the endpoints and their handlers.
 * Mounted by a RouteGroup, like an EndPoints object.
 */
export class Channel {
	private readonly _list = new RouteList<WSRouteDef>( );	// the endpoints, in the order of their declaration

	/**
	 * Every endpoint, in the order of their declaration.
	 */
	get routes(): readonly WSRouteDef[] {
		return this._list.all;
	}

	/**
	 * Notes an endpoint. handler: { onOpen?, onMessage, onClose? }, its methods are
	 * called on that object (an object literal, or the channel itself:
	 * this.route( "/notif", this, { need } )), or only the message handler, which then
	 * runs with the channel as "this". Throws on an invalid path, a missing need, an
	 * invalid maxPayload or leaseMinutes, a handler without onMessage or a duplicate
	 * endpoint.
	 */
	route( path: string, handler: WSHandler | WSMessageHandler, options: WSOptions ) {
		// the path and the need: throws on an invalid path, one with a parameter, or
		// without a need
		checkFixedPath( path );

		const key = routeKey( "ws", path );
		checkNeed( key, options );

		// throws on a maxPayload that is not an integer > 0
		const maxPayload = options.maxPayload ?? DEFAULT_MAX_PAYLOAD;
		const isValidPayload = isUIntNumber( maxPayload ) && maxPayload !== 0;
		if( !isValidPayload ) {
			throw new Error( "ws: maxPayload must be an integer > 0" );
		}

		// throws on a lease that is not a positive number of minutes
		const lease = options.leaseMinutes;
		const isValidLease = lease === undefined || ( isNumber( lease ) && lease > 0 );
		if( !isValidLease ) {
			throw new Error( "ws: leaseMinutes must be a number > 0" );
		}

		const leaseMs = lease === undefined ? 0 : Math.round( lease * 60_000 );

		// the handler as an object: throws without onMessage
		const full: WSHandler = typeof handler === "function" ? { onMessage: handler.bind( this ) } : handler;
		if( !isFunction( full?.onMessage ) ) {
			throw new Error( `ws: ${path}: onMessage is required` );
		}

		// noted: throws on a duplicate endpoint
		this._list.add( key, { path, handler: full, need: options.need, maxPayload, leaseMs } );
	}
}

// ### Socket and message ######################################################

// what a socket knows of its access: its session (null in an unprotected group), whose
// user is replaced at each renewal of the lease
interface SocketState {
	session: Session;	// a copy, owned by the socket
}

/**
 * One open WebSocket, as seen by the handlers: its path, its user, send and close.
 */
export class WSocket {
	/**
	 * Wraps the open socket of the endpoint at path.
	 */
	constructor(
		private readonly _ws: WebSocket,		// the socket of the ws library
		readonly path: string,					// full path of the endpoint
		private readonly _state: SocketState,	// its session, renewed by open( )
		private readonly _auth: Auth			// the Auth of the group, null in an unprotected group
	) {
	}

	/**
	 * The identity of the socket, null in an unprotected group. A snapshot: the same user
	 * for the whole life of the socket, its data refreshed at each renewal of the lease.
	 * Decide with hasRight, not with its groups.
	 */
	get user( ): Identity {
		return this._state.session?.user ?? null;
	}

	/**
	 * True until the socket is closing.
	 */
	get isOpen( ): boolean {
		return this._ws.readyState === this._ws.OPEN;
	}

	/**
	 * True if the user of the socket has the right now (the check of Auth, with its
	 * cache). False without user.
	 */
	async hasRight( right: string ): Promise<boolean> {
		const user = this.user;
		if( !this._auth || !user ) {
			return false;
		}

		return this._auth.hasRight( user, right );
	}

	/**
	 * Sends data while the socket is open: strings and buffers as they are, anything
	 * else as JSON. Nothing is sent once it is closing.
	 */
	send( data: unknown ) {
		if( this.isOpen ) {
			const isRaw = isString( data ) || Buffer.isBuffer( data );
			this._ws.send( isRaw ? data : JSON.stringify( data ) );
		}
	}

	/**
	 * Closes the socket with the code and the reason.
	 */
	close( code = 1000, reason = "" ) {
		this._ws.close( code, reason );
	}
}

/**
 * Thrown when a message cannot be read as asked: the socket is closed with 1007.
 */
export class WSDataError extends Error {
	/**
	 * An error with its message, sent as the close reason.
	 */
	constructor( message: string ) {
		super( message );
		this.name = "WSDataError";
	}
}

/**
 * A received message: the raw bytes, read as needed.
 */
export class WSData {
	/**
	 * A message of buffer.
	 */
	constructor(
		readonly buffer: Buffer,	// the raw bytes
		readonly isBinary: boolean	// sent as binary, not as text
	) {
	}

	/**
	 * The bytes read as UTF-8 text.
	 */
	get text( ): string {
		return this.buffer.toString( "utf-8" );
	}

	/**
	 * The text read as JSON. Throws a WSDataError on invalid JSON (closes with 1007).
	 */
	get json( ): any {
		try {
			return JSON.parse( this.text );
		}
		catch {
			throw new WSDataError( "invalid JSON message" );
		}
	}
}

/**
 * The bytes of a received message as one Buffer (ws may give a list of fragments, or
 * an ArrayBuffer).
 */
function toBuffer( raw: RawData ): Buffer {
	if( Buffer.isBuffer( raw ) ) {
		return raw;
	}

	return Array.isArray( raw ) ? Buffer.concat( raw ) : Buffer.from( raw );
}

// ### Tickets #################################################################

/**
 * What consuming a ticket gives: the session it carries, or the reason of the refusal.
 */
export interface TicketUse {
	session: Session;	// null when refused
	reason: string;		// null when accepted: "missing", "unknown or expired", "other endpoint"
}

/**
 * One-time tickets, in memory: valid TICKET_TTL_MS, bound to an endpoint and a session.
 */
export class TicketStore {
	// by ticket: its endpoint (full path), its session, its end of validity (ms, Date.now)
	private readonly _tickets = new Map<string, { path: string, session: Session, expires: number }>( );

	/**
	 * Issues a ticket for the session on the endpoint at path. Throws a 503 HttpError
	 * while the store is full.
	 */
	issue( path: string, session: Readonly<Session> ): string {
		// the expired tickets dropped first: throws if the store is still full
		this._sweep( );

		if( this._tickets.size >= MAX_TICKETS ) {
			throw new HttpError( 503 );
		}

		// a new random ticket, valid TICKET_TTL_MS, with a copy of the session
		const ticket = randomBytes( 32 ).toString( "base64url" );
		const copy: Session = { id: session.id, kind: session.kind, user: session.user, stepUpUntil: session.stepUpUntil };
		this._tickets.set( ticket, { path, session: copy, expires: Date.now( ) + TICKET_TTL_MS } );
		return ticket;
	}

	/**
	 * Consumes a ticket for the endpoint at path: it is destroyed whatever the result,
	 * one try only.
	 */
	consume( ticket: string, path: string ): TicketUse {
		// returns a refusal without ticket
		if( !ticket ) {
			return { session: null, reason: "missing" };
		}

		// destroyed at once, whatever the result
		const entry = this._tickets.get( ticket );
		this._tickets.delete( ticket );

		// returns a refusal for an unknown or expired ticket, or one of another endpoint
		const isValid = !!entry && entry.expires >= Date.now( );
		if( !isValid ) {
			return { session: null, reason: "unknown or expired" };
		}

		if( entry.path !== path ) {
			return { session: null, reason: "other endpoint" };
		}

		return { session: entry.session, reason: null };
	}

	/**
	 * Drops the expired tickets.
	 */
	private _sweep( ) {
		const now = Date.now( );

		for( const [ticket, entry] of this._tickets ) {
			if( entry.expires < now ) {
				this._tickets.delete( ticket );
			}
		}
	}
}

// ### Upgrade #################################################################

/**
 * The options of createUpgradeHandler.
 */
export interface UpgradeOptions {
	// ms between two pings: a socket that did not answer the previous one is closed
	pingMs?: number;
}

// a WebSocket endpoint, as served
interface Endpoint {
	path: string;				// full path of the endpoint
	route: WSRouteDef;			// its route, as noted by its channel
	tickets: TicketStore;		// null: unprotected group
	auth: Auth;					// the Auth of the group, null: unprotected group
	server: WebSocketServer;	// the ws server of the endpoint (noServer): holds its sockets
}

/**
 * What createUpgradeHandler gives to the HTTP server.
 */
export interface UpgradeHandler {
	/**
	 * The listener of the "upgrade" event of the HTTP server.
	 */
	upgrade( req: IncomingMessage, socket: Duplex, head: Buffer ): void;

	/**
	 * Closes every open socket (1001, going away) and stops the pings.
	 */
	close( ): void;
}

/**
 * Handles the WebSocket endpoints of the given groups:
 * server.on( "upgrade", handler.upgrade ). Throws on an endpoint in two groups.
 */
export function createUpgradeHandler( groups: readonly RouteGroup[], options: UpgradeOptions = {} ): UpgradeHandler {
	// the endpoints of every group, by path without case: throws on one in two groups
	const endpoints = new Map<string, Endpoint>( );

	for( const group of groups ) {
		for( const { path, route, tickets, auth } of group.sockets( ) ) {
			const key = path.toLowerCase( );
			if( endpoints.has( key ) ) {
				throw new Error( `duplicate websocket endpoint ${path}` );
			}

			const server = new WebSocketServer( { noServer: true, maxPayload: route.maxPayload } );
			endpoints.set( key, { path, route, tickets, auth, server } );
		}
	}

	// the pings: alive holds the sockets that answered the last one
	const alive = new WeakSet<WebSocket>( );
	const timer = startPing( endpoints, alive, options.pingMs ?? DEFAULT_PING_MS );

	// close: stops the pings, then closes every open socket
	const close = ( ) => {
		clearInterval( timer );

		for( const { server } of endpoints.values( ) ) {
			for( const ws of server.clients ) {
				ws.close( 1001, "server shutdown" );
			}
		}
	};

	// upgrade: a request refused gets a bare HTTP answer, any other its socket
	const upgrade = ( req: IncomingMessage, socket: Duplex, head: Buffer ) => {
		// answers the status and closes the connection
		const refuse = ( status: number ) => {
			socket.end( `HTTP/1.1 ${status} ${statusText( status )}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n` );
		};

		// the url: returns a 400 when it cannot be read
		let url: URL;
		try {
			url = new URL( req.url ?? "", "http://localhost" );
		}
		catch {
			return refuse( 400 );
		}

		// the endpoint: returns a 404 for an unknown path
		const endpoint = endpoints.get( url.pathname.toLowerCase( ) );
		if( !endpoint ) {
			return refuse( 404 );
		}

		// behind a guard, the session comes from the ticket: returns a 401 for a ticket
		// refused, logged
		let session: Session = null;
		if( endpoint.tickets ) {
			const ticket = url.searchParams.get( "ticket" ) ?? "";
			const use = endpoint.tickets.consume( ticket, endpoint.path );
			if( !use.session ) {
				SecurityLog.app.log( "auth.ticket.refused", { reason: use.reason } );
				return refuse( 401 );
			}

			session = use.session;
		}

		// the socket opened, then served
		endpoint.server.handleUpgrade( req, socket, head, ws => open( endpoint, ws, session, alive ) );
	};

	return { upgrade, close };
}

/**
 * Pings the open sockets of the endpoints every ms: a socket that did not answer the
 * previous ping is terminated.
 */
function startPing( endpoints: Map<string, Endpoint>, alive: WeakSet<WebSocket>, ms: number ): NodeJS.Timeout {
	// each round, every socket of every endpoint
	const timer = setInterval( ( ) => {
		for( const { server } of endpoints.values( ) ) {
			for( const ws of server.clients ) {
				// no answer to the previous ping: terminated
				if( !alive.has( ws ) ) {
					ws.terminate( );
					continue;
				}

				// pinged again: alive once it answers (pong)
				alive.delete( ws );
				ws.ping( );
			}
		}
	}, ms );

	// the pings do not keep the process alive
	timer.unref( );
	return timer;
}

/**
 * The rights a renewal checks again: those of the need. A need function is checked at
 * the opening only (it reads the request of the ticket, gone since), null needs none.
 */
function rightsToRecheck( need: Need ): readonly string[] {
	if( isString( need ) ) {
		return [need];
	}

	if( isArray( need ) ) {
		return need;
	}

	return [];
}

/**
 * True for a control message of z4js: a text frame whose first byte is \0.
 */
function isControl( buffer: Buffer, isBinary: boolean ): boolean {
	return !isBinary && buffer.length > 0 && buffer[0] === CONTROL_MARK;
}

/**
 * Serves an open socket: its open, messages and close handled one after the other, in
 * order, by the handler of its endpoint; its session watched, its lease kept.
 */
function open( endpoint: Endpoint, ws: WebSocket, session: Session, alive: WeakSet<WebSocket> ) {
	const logger = Logger.app;
	const { handler, need, leaseMs } = endpoint.route;
	const state: SocketState = { session };
	const socket = new WSocket( ws, endpoint.path, state, endpoint.auth );

	// alive while it answers the pings
	alive.add( ws );
	ws.on( "pong", ( ) => alive.add( ws ) );

	// closed by z4js about the access: 1008 and the reason
	const deny = ( reason: string ) => socket.close( POLICY_CLOSE, reason );

	// the session watched by Auth: its end closes the socket. the unwatch arrives later
	// (async): called at once if the socket is already closed
	let closed = false;
	let unwatch: ( ) => void = null;

	if( session ) {
		const watching = endpoint.auth.watchSocket( session.id, session.user.id, ( ) => deny( "session ended" ) );
		watching.then( u => {
			unwatch = u;
			if( closed ) {
				u( );
			}
		} );
	}

	// the lease: closes the socket at its end, extended by each renewal
	let leaseTimer: NodeJS.Timeout = null;
	const extendLease = ( ) => {
		clearTimeout( leaseTimer );
		leaseTimer = setTimeout( ( ) => deny( "lease expired" ), leaseMs );
		leaseTimer.unref( );
	};

	if( session && leaseMs ) {
		extendLease( );
	}

	// a renewal: the same session, the identity, the rights of the need (a function only
	// at the opening); closes the socket and returns when refused
	const renew = async ( token: string ) => {
		const renewal = await endpoint.auth.checkRenewal( session.id, state.session.user.id, token );
		if( !renewal.user ) {
			deny( "renewal refused" );
			return;
		}

		for( const right of rightsToRecheck( need ) ) {
			if( !await endpoint.auth.hasRight( renewal.user, right ) ) {
				deny( "renewal refused" );
				return;
			}
		}

		// accepted: the fresh identity, and a new lease
		state.session = { ...state.session, user: renewal.user };
		if( leaseMs ) {
			extendLease( );
		}
	};

	// a control message: "\0z4:renew <token>" behind a guard; anything else closes
	const control = async ( text: string ) => {
		const command = text.startsWith( CONTROL_PREFIX ) ? text.slice( CONTROL_PREFIX.length ) : "";
		const [name, argument] = command.split( " " );
		const isRenewal = name === "renew" && !!argument && !!session;
		if( !isRenewal ) {
			deny( "invalid control message" );
			return;
		}

		await renew( argument );
	};

	// the calls of one socket are chained: in order, never two at the same time
	let chain = Promise.resolve( );
	let pending = 0;

	// queues a call. always: onClose runs even when too many messages are waiting
	const run = ( call: ( ) => unknown, always = false ) => {
		// too many calls waiting: the socket is closed (1008), returns
		pending++;
		const isFlooded = pending > MAX_PENDING && !always;
		if( isFlooded ) {
			pending--;
			socket.close( POLICY_CLOSE, "too many messages" );
			return;
		}

		// run after the previous call
		chain = chain.then( async ( ) => {
			try {
				await call( );
			}
			catch( e ) {
				// an unreadable message is the client's fault: 1007. anything else is ours: 1011
				if( e instanceof WSDataError ) {
					socket.close( 1007, e.message );
				}
				else {
					logger.error( "ws.handler.failed", { path: endpoint.path, error: e } );
					socket.close( 1011 );
				}
			}
			finally {
				pending--;
			}
		} );
	};

	// a message: a control message is handled by z4js, never given to onMessage
	const receive = ( raw: RawData, isBinary: boolean ) => {
		const buffer = toBuffer( raw );
		if( isControl( buffer, isBinary ) ) {
			run( ( ) => control( buffer.toString( "utf-8" ) ) );
		}
		else {
			run( ( ) => handler.onMessage( socket, new WSData( buffer, isBinary ) ) );
		}
	};

	// closed: the lease and the watch end, then onClose
	const onClosed = ( code: number ) => {
		closed = true;
		clearTimeout( leaseTimer );
		unwatch?.( );
		run( ( ) => handler.onClose?.( socket, code ), true );
	};

	// the events of the socket: its messages and its close are queued, its errors logged
	ws.on( "message", receive );
	ws.on( "close", onClosed );
	ws.on( "error", e => logger.warn( "ws.error", { path: endpoint.path, error: e } ) );

	// onOpen, the first call
	run( ( ) => handler.onOpen?.( socket ) );
}
