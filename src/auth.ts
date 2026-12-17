/**
 *     _____ __
 *    |__   /  / _
 *      /  /  /_| |_
 *     /  /\____   _|
 *    /_____|   |_|
 *
 * @file auth.ts
 * @author Etienne Cochard
 *
 * @copyright (c) 2026 R-libre ingenierie
 *
 * Use of this source code is governed by an MIT-style license
 * that can be found in the LICENSE file or at https://opensource.org/licenses/MIT.
 **/

// Auth: the sensitive part of the users and their sessions. The storage is delegated
// to two providers (stores.ts): they store and find, Auth decides.
//
//   const users = new UserManager( );                 // or the store of the application
//   const sessions = new SessionManager( );
//   const auth = new Auth( { config, users, sessions } );
//   RouteGroup.guarded( "/api/v1", auth );
//   RouteGroup.unprotected( "/auth" ).add( "/", auth.endPoints );   // /login, /refresh, /logout, /stepup
//
// Sessions: opaque tokens, no cookie. At login, the client receives two random tokens:
// - the access token, sent with every request: "Authorization: Bearer <token>". It
//   lives config.session.accessMinutes: a leaked one (proxy log...) is soon useless.
// - the refresh token, sent to /refresh only, to get a new pair before the access
//   token expires. Without a refresh within config.session.refreshMinutes, the session
//   ends.
// Each refresh replaces both tokens. An old refresh token used again means it was
// copied (by a thief, or the thief came first): the whole session ends at once. Two
// simultaneous refreshes with the same token: the store rotates only once (conditional
// rotation), the second one is handled as a reuse.
// Only the SHA-256 of the tokens is stored: a leak of the table opens no session.
//
// The guard of a guarded group checks the access token, loads the identity and sets
// the session of the request (ctx.session), or answers 401. Sessions and identities are
// cached 5 s: a revoked session may still pass during those seconds.
//
// Rights: the union of the rights of the groups of the identity (rights.ts), checked by
// the need of each route or by auth.hasRight. auth.setGroups gives groups to a user,
// only those whose every right the actor holds himself.
//
// Login: the envelope stays here whatever the store: rate limits per IP, failures
// counted per login (then that login is refused for a while), security log. Step-up:
// a sensitive route adds the filter Auth.stepUp; the client confirms its identity with
// POST /stepup { method, ...proof } (default method "password").
//
// Sockets: a socket opened behind a guard belongs to a session for its whole life
// (ws.ts). The end of the session closes it (logout, revokeUser, reused refresh token,
// eviction, revokeKey), and so does its expiry: a table in memory, only for the
// sessions that have sockets, holds their expiry (pushed back by each refresh) and one
// timer per session.
//
// API keys, for programs calling the REST API: a key is a permanent session of its user
// (kind "key"), sent as an access token (Authorization: Bearer z4k_...). No refresh,
// an optional expiry, never a step-up, not counted in maxPerUser but limited by
// maxKeysPerUser. The application writes its own routes around createKey, keysOf and
// revokeKey (with its need, and a step-up).

import { createHash, randomBytes, randomUUID } from "node:crypto";
import type { Request, RequestHandler } from "express";
import type { Config } from "./config";
import { requestOf } from "./context";
import type { Ctx } from "./context";
import { EndPoints } from "./endpoints";
import type { Filter } from "./endpoints";
import { HttpError } from "./http-error";
import { SecurityLog } from "./logger";
import { RateLimiter, refuse } from "./ratelimit";
import { requestIdOf, requestUser, rightMatches } from "./rights";
import type { Identity, SessionStore, StoredSession, UserStore } from "./stores";
import { dropOldest, isString } from "./tools";

const CACHE_MS = 5000;
const MAX_CACHED = 1000;
const TOKEN_BYTES = 32;

// base64url of TOKEN_BYTES: 43 characters
const TOKEN_RE = /^[A-Za-z0-9_-]{43}$/;

// an API key: a recognizable prefix (secret scanners, humans), then a token
const KEY_PREFIX = "z4k_";
const KEY_RE = /^z4k_[A-Za-z0-9_-]{43}$/;

// longest label of an API key, in characters (the column of the store)
const MAX_KEY_LABEL = 100;

// longest delay of a timer (setTimeout): a later expiry is reached in several steps
const MAX_TIMER_MS = 2 ** 31 - 1;

// ### Types ####################################################################

/**
 * What the client receives at login and at each refresh. Durations in seconds.
 */
export interface SessionTokens {
	access: string;				// sent with every request
	refresh: string;			// sent to /refresh only
	accessExpiresIn: number;	// s
	refreshExpiresIn: number;	// s
}

/**
 * Checks a proof of identity for the step-up (the body of POST /stepup: ctx.bodyValue).
 */
export type StepUpVerifier = ( user: Identity, ctx: Ctx ) => Promise<boolean>;

/**
 * An API key as listed for its user: never the key itself.
 */
export interface ApiKeyInfo {
	id: string;		// to revoke it
	label: string;	// "billing server"
	created: Date;	// its creation
	expires: Date;	// null: permanent
}

/**
 * What Auth is made of.
 */
export interface AuthOptions {
	config: Config;										// reads its sections session and rateLimit
	users: UserStore;									// the users and their groups
	sessions: SessionStore;								// the sessions
	stepUpVerifiers?: Record<string, StepUpVerifier>;	// proofs added to "password", by name ("totp"...)
}

// a session found by its access token, with its identity, kept CACHE_MS
interface Entry {
	sessionId: string;			// the stored session
	kind: "session" | "key";	// a login session, or an API key
	user: Identity;				// frozen
	accessExpires: number;	// ms, null for a key without expiry
	stepUpUntil: number;	// ms
	expires: number;		// end of the cache entry, ms
}

// the open sockets of a session, and when the session expires
interface Watched {
	expires: number;				// ms, null: never (a key without expiry)
	closers: Set<( ) => void>;		// one per socket: closes it
	timer: NodeJS.Timeout;			// fires at the expiry, null without expiry
}

/**
 * What a renewal of the lease of a socket gives: the fresh identity, or the reason of
 * the refusal.
 */
export interface Renewal {
	user: Identity;		// null when refused
	reason: string;		// null when accepted: "unknown token", "other session", "expired"
}

// the hash of a token and its expiry (ms)
interface TokenHash {
	hash: string;		// SHA-256, hex
	expires: number;	// ms
}

/**
 * True for a string that has the form of a token.
 */
function isToken( v: unknown ): v is string {
	return isString( v ) && TOKEN_RE.test( v );
}

/**
 * True for a string that has the form of an API key.
 */
function isKey( v: unknown ): v is string {
	return isString( v ) && KEY_RE.test( v );
}

/**
 * The SHA-256 of a token or a key, hex: what the store keeps.
 */
function hashToken( token: string ): string {
	return createHash( "sha256" ).update( token ).digest( "hex" );
}

/**
 * Throws a 403 for an API key: a key is never raised by a step-up.
 */
function refuseKey( kind: string ) {
	if( kind === "key" ) {
		throw new HttpError( 403, "no step-up for an API key" );
	}
}

/**
 * A new random token.
 */
function newToken( ): string {
	return randomBytes( TOKEN_BYTES ).toString( "base64url" );
}

// ### Auth #####################################################################

/**
 * Users, sessions and rights of the application: login, tokens, refresh, logout,
 * step-up, the guard of the guarded groups, the rights. One instance per application.
 */
export class Auth {
	readonly loginLimiter: RateLimiter;		// /login and /stepup, per IP
	readonly refreshLimiter: RateLimiter;	// /refresh, per IP

	// POST /login { login, password } and /refresh { refresh } -> tokens, POST /logout
	// { refresh }, POST /stepup. To mount in an unprotected group: the access token is
	// expired when refreshing
	readonly endPoints: EndPoints;

	private readonly _users: UserStore;							// the users and their groups
	private readonly _sessions: SessionStore;					// the sessions
	private readonly _cache = new Map<string, Entry>( );		// by access hash
	private _groups: { rights: Map<string, string[]>, expires: number } = null;	// rights by group, cached
	private readonly _failures: RateLimiter;					// failed logins and step-ups, per login
	private readonly _verifiers: Record<string, StepUpVerifier>;	// step-up proofs by method
	private readonly _accessMs: number;							// life of an access token
	private readonly _refreshMs: number;						// life of a refresh token
	private readonly _stepUpMs: number;							// life of a step-up
	private readonly _maxPerUser: number;						// open sessions of one user
	private readonly _maxKeysPerUser: number;					// API keys of one user, 0: none
	private readonly _watched = new Map<string, Watched>( );	// the sessions that have open sockets, by id

	/**
	 * Reads its settings in config.session and config.rateLimit.
	 */
	constructor( options: AuthOptions ) {
		const { config, users, sessions } = options;
		this._users = users;
		this._sessions = sessions;

		// durations and limits of the sessions
		this._accessMs = config.session.accessMinutes * 60_000;
		this._refreshMs = config.session.refreshMinutes * 60_000;
		this._stepUpMs = config.session.stepUpMinutes * 60_000;
		this._maxPerUser = config.session.maxPerUser;
		this._maxKeysPerUser = config.session.maxKeysPerUser;

		// rate limits
		const limits = config.rateLimit;
		this.loginLimiter = new RateLimiter( "login", limits.loginPerMinute, 60_000 );
		this.refreshLimiter = new RateLimiter( "refresh", limits.refreshPerMinute, 60_000 );
		this._failures = new RateLimiter( "login-failures", limits.loginFailures, limits.loginFailureMinutes * 60_000 );

		// the step-up proofs, password first
		this._verifiers = { password: this._verifyPassword, ...options.stepUpVerifiers };

		// last: its routes use the limiters
		this.endPoints = new AuthEP( this, this._guardFilter );
	}

	// arrow functions and properties below: they can be taken out of the object

	// ### Login and sessions ###################################################

	/**
	 * ms before this login may be tried again after too many failures, 0 if it may.
	 */
	readonly loginBlockedFor = ( login: string ): number => {
		return isString( login ) ? this._failures.waitFor( login ) : 0;
	};

	/**
	 * Login with a password, checked by the user store: the tokens, or null (blocked
	 * login, unknown login, wrong password, account without password).
	 */
	readonly login = async ( login: string, password: string, requestId?: string ): Promise<SessionTokens> => {
		// returns null for a login blocked after too many failures
		if( this.loginBlockedFor( login ) ) {
			return null;
		}

		// the store checks the password; an unknown login takes the same time
		const isLogin = isString( login ) && !!login;
		const userId = isLogin ? await this._users.verifyPassword( login, password ) : null;

		// refused: counted against the login, logged, returns null
		if( !userId ) {
			if( isLogin ) {
				this._failures.hit( login );
			}

			SecurityLog.app.log( "auth.login.failed", { login: isLogin ? login : null }, requestId );
			return null;
		}

		this._failures.reset( login );
		SecurityLog.app.log( "auth.login.ok", { user: userId }, requestId );
		return this.create( userId );
	};

	/**
	 * Opens a session for a user checked by other means (SSO, magic link...). Above
	 * maxPerUser, the oldest sessions of the user end.
	 */
	readonly create = async ( userId: string ): Promise<SessionTokens> => {
		// the expired sessions go first
		const now = Date.now( );
		await this._sessions.purge( now );

		// the session and its tokens
		const { tokens, access, refresh } = this._pair( now );
		const session: StoredSession = {
			id: randomUUID( ),
			userId,
			created: now,
			kind: "session",
			label: null,
			accessHash: access.hash,
			accessExpires: access.expires,
			refreshHash: refresh.hash,
			refreshExpires: refresh.expires,
			previousRefreshHash: null,
			stepUpUntil: 0,
		};

		await this._sessions.insert( session );

		// above maxPerUser sessions (keys apart), the oldest end
		await this._dropOldest( userId );
		return tokens;
	};

	/**
	 * A new pair for a valid refresh token. null: unknown, expired or reused (answer
	 * 401). A replaced refresh token used again ends the whole session.
	 */
	readonly refresh = async ( refreshToken: string ): Promise<SessionTokens> => {
		// returns null for a malformed or unknown token
		if( !isToken( refreshToken ) ) {
			return null;
		}

		const hash = hashToken( refreshToken );
		const session = await this._sessions.byRefresh( hash );
		if( !session ) {
			return null;
		}

		// a replaced token: the session ends, returns null
		const isReused = session.refreshHash !== hash;
		if( isReused ) {
			await this._revokeReused( session );
			return null;
		}

		// returns null for an expired session
		const now = Date.now( );
		if( session.refreshExpires < now ) {
			return null;
		}

		// the new pair, only if no other rotation came first: otherwise a reuse, the
		// session ends and returns null
		const { tokens, access, refresh } = this._pair( now );
		const newTokens = { accessHash: access.hash, accessExpires: access.expires, refreshHash: refresh.hash, refreshExpires: refresh.expires };
		const rotated = await this._sessions.rotate( session.id, hash, newTokens );
		if( !rotated ) {
			await this._revokeReused( session );
			return null;
		}

		// the replaced access token ends now, not at its own expiry; the sockets of the
		// session live until the new refresh expiry
		this._forgetSession( session.id );

		const watched = this._watched.get( session.id );
		if( watched ) {
			watched.expires = refresh.expires;
		}

		return tokens;
	};

	/**
	 * Logout, with the refresh token: ends the session. Nothing for an unknown or
	 * replaced token.
	 */
	readonly logout = async ( refreshToken: string ): Promise<void> => {
		// returns for a malformed token
		if( !isToken( refreshToken ) ) {
			return;
		}

		// the current token of a session only
		const hash = hashToken( refreshToken );
		const session = await this._sessions.byRefresh( hash );
		const isCurrent = !!session && session.refreshHash === hash;
		if( isCurrent ) {
			await this._endSession( session.id );
		}
	};

	/**
	 * Ends every session of the user (password changed, account disabled...).
	 */
	readonly revokeUser = async ( userId: string ): Promise<void> => {
		for( const session of await this._sessions.ofUser( userId ) ) {
			await this._endSession( session.id );
		}

		SecurityLog.app.log( "auth.session.revoked", { user: userId, reason: "all sessions" } );
	};

	/**
	 * The guard of a guarded group: sets the session of the request, or answers 401.
	 */
	readonly guard: RequestHandler = async ( req, _res, next ) => {
		await this._authenticate( req );
		next( );
	};

	// ### Step-up ##############################################################

	/**
	 * Route filter (after the guard): a raised session, or 403 "step-up required".
	 * Static: it only reads the session of the request, a route declares it without the
	 * instance.
	 */
	static readonly stepUp: Filter = ( ctx: Ctx ) => {
		const req = requestOf( ctx );
		const isRaised = !!req.session && req.session.stepUpUntil >= Date.now( );
		if( !isRaised ) {
			SecurityLog.app.log( "auth.stepup.required", { user: req.session?.user.id ?? null }, req.id );
			throw new HttpError( 403, "step-up required" );
		}
	};

	/**
	 * Raises the session of the request for stepUpMinutes, once the identity is
	 * confirmed (by stepUpWith, or by the application itself). Throws without a session,
	 * and a 403 for an API key.
	 */
	readonly grantStepUp = async ( ctx: Ctx ): Promise<void> => {
		// throws on a route without the guard, and a 403 for an API key
		const req = requestOf( ctx );
		if( !req.session ) {
			throw new Error( "grantStepUp: no session (route without the guard)" );
		}

		refuseKey( req.session.kind );

		// stored, then seen by the next requests too
		const until = Date.now( ) + this._stepUpMs;
		await this._sessions.setStepUp( req.session.id, until );
		req.session.stepUpUntil = until;
		this._forgetSession( req.session.id );

		SecurityLog.app.log( "auth.stepup.ok", { user: req.session.user.id }, req.id );
	};

	/**
	 * Checks the proof with the verifier of the method and raises the session. False if
	 * refused; failures count with the failed logins of the same login. Throws a 400 for
	 * an unknown method, a 403 for an API key.
	 */
	readonly stepUpWith = async ( ctx: Ctx, method: string ): Promise<boolean> => {
		// throws a 403 for an API key, before any proof is checked
		refuseKey( ctx.session.kind );

		// throws a 400 for an unknown method
		const verifier = Object.hasOwn( this._verifiers, method ) ? this._verifiers[method] : null;
		if( !verifier ) {
			throw new HttpError( 400, "unknown step-up method" );
		}

		// accepted: the session is raised, returns true
		const user = ctx.session.user;
		const isAccepted = !this.loginBlockedFor( user.login ) && await verifier( user, ctx );
		if( isAccepted ) {
			this._failures.reset( user.login );
			await this.grantStepUp( ctx );
			return true;
		}

		this._failures.hit( user.login );
		SecurityLog.app.log( "auth.stepup.failed", { user: user.id, method }, requestOf( ctx ).id );
		return false;
	};

	// ### API keys #############################################################

	/**
	 * Creates an API key for the user: the key, given once (only its hash is kept).
	 * expires: none for a permanent key. Throws a 400 for an empty or too long label, or
	 * an expiry already past; a 409 above maxKeysPerUser.
	 */
	readonly createKey = async ( userId: string, label: string, expires?: Date ): Promise<string> => {
		// throws a 400 for an invalid label or expiry
		const now = Date.now( );
		const text = isString( label ) ? label.trim( ) : "";
		const isValidLabel = text.length > 0 && text.length <= MAX_KEY_LABEL;
		if( !isValidLabel ) {
			throw new HttpError( 400, "invalid key label" );
		}

		const expiresMs = expires ? expires.getTime( ) : null;
		const isValidExpiry = expiresMs === null || expiresMs > now;
		if( !isValidExpiry ) {
			throw new HttpError( 400, "invalid key expiry" );
		}

		// the expired keys go first; throws a 409 when the user has all his keys
		await this._sessions.purge( now );
		const keys = ( await this._sessions.ofUser( userId ) ).filter( s => s.kind === "key" );
		if( keys.length >= this._maxKeysPerUser ) {
			throw new HttpError( 409, "too many keys" );
		}

		// a permanent session without refresh token
		const key = KEY_PREFIX + newToken( );
		const id = randomUUID( );
		const session: StoredSession = {
			id,
			userId,
			created: now,
			kind: "key",
			label: text,
			accessHash: hashToken( key ),
			accessExpires: expiresMs,
			refreshHash: null,
			refreshExpires: null,
			previousRefreshHash: null,
			stepUpUntil: 0,
		};

		await this._sessions.insert( session );
		SecurityLog.app.log( "auth.key.created", { user: userId, key: id, label: text } );
		return key;
	};

	/**
	 * The API keys of the user: id, label, creation, expiry. Never the keys themselves.
	 */
	readonly keysOf = async ( userId: string ): Promise<ApiKeyInfo[]> => {
		const sessions = await this._sessions.ofUser( userId );
		const keys = sessions.filter( s => s.kind === "key" );
		return keys.map( k => {
			const expires = k.accessExpires === null ? null : new Date( k.accessExpires );
			return { id: k.id, label: k.label, created: new Date( k.created ), expires };
		} );
	};

	/**
	 * Removes an API key of the user; actor: who removes it, for the log. Throws a 404 for
	 * a key unknown or of another user (its existence is not told).
	 */
	readonly revokeKey = async ( actor: Identity, userId: string, keyId: string ): Promise<void> => {
		// throws a 404 unless the key belongs to the user
		const sessions = await this._sessions.ofUser( userId );
		const isHisKey = sessions.some( s => s.id === keyId && s.kind === "key" );
		if( !isHisKey ) {
			throw new HttpError( 404 );
		}

		await this._endSession( keyId );
		SecurityLog.app.log( "auth.key.revoked", { user: userId, key: keyId, actor: actor?.id ?? null }, requestIdOf( actor ) );
	};

	// ### Rights ###############################################################

	/**
	 * True if the user has the right (rights of his groups, cached CACHE_MS). A refusal
	 * is logged (auth.forbidden).
	 */
	readonly hasRight = async ( user: Identity, right: string ): Promise<boolean> => {
		const rights = await this._rightsOf( user );
		const granted = rightMatches( rights, right );

		if( !granted ) {
			SecurityLog.app.log( "auth.forbidden", { user: user?.id ?? null, right }, requestIdOf( user ) );
		}

		return granted;
	};

	/**
	 * Gives the user these groups, only if the actor holds every right of each of them
	 * (nobody gives what he does not have). Throws a 403 otherwise (auth.rights.refused),
	 * and an Error when the user store cannot change groups (LDAP).
	 */
	readonly setGroups = async ( actor: Identity, userId: string, groupIds: readonly string[] ): Promise<void> => {
		// throws when the groups are managed elsewhere
		if( !this._users.setGroups ) {
			throw new Error( "auth.setGroups: the user store does not change groups" );
		}

		// an unknown group, or one with a right the actor does not hold: logged, throws a 403
		const mine = await this._rightsOf( actor );
		const groups = await this._groupRights( );
		const refused = groupIds.filter( id => {
			const rights = groups.get( id );
			return !rights || !rights.every( r => rightMatches( mine, r ) );
		} );

		if( refused.length > 0 ) {
			SecurityLog.app.log( "auth.rights.refused", { actor: actor.id, user: userId, groups: refused }, requestIdOf( actor ) );
			throw new HttpError( 403 );
		}

		// stored, then the cached identities of the user are forgotten
		await this._users.setGroups( userId, [...groupIds] );
		SecurityLog.app.log( "auth.rights.changed", { actor: actor.id, user: userId, groups: [...groupIds] }, requestIdOf( actor ) );
		this._forgetUser( userId );
	};

	// ### Sockets ##############################################################
	// called by ws.ts, not by the application

	/**
	 * Watches a socket of the session: close is called when the session ends or expires.
	 * Returns the function to call once the socket is closed. An unknown session (ended
	 * meanwhile) closes the socket at once.
	 */
	readonly watchSocket = async ( sessionId: string, userId: string, close: ( ) => void ): Promise<( ) => void> => {
		// its expiry, from the store: closes at once and returns for a session already gone
		const sessions = await this._sessions.ofUser( userId );
		const session = sessions.find( s => s.id === sessionId );
		if( !session ) {
			close( );
			return ( ) => { };
		}

		// the entry of the session, created with its timer for its first socket
		let watched = this._watched.get( sessionId );
		if( !watched ) {
			const expires = session.kind === "key" ? session.accessExpires : session.refreshExpires;
			watched = { expires, closers: new Set( ), timer: null };
			this._watched.set( sessionId, watched );
			this._arm( sessionId, watched );
		}

		watched.closers.add( close );

		// unwatch: the last socket removes the entry and its timer
		return ( ) => {
			watched.closers.delete( close );
			if( watched.closers.size === 0 && this._watched.get( sessionId ) === watched ) {
				clearTimeout( watched.timer );
				this._watched.delete( sessionId );
			}
		};
	};

	/**
	 * Checks the token sent to renew the lease of a socket of the session: the same
	 * session, still valid. A refusal is logged (auth.lease.refused).
	 */
	readonly checkRenewal = async ( sessionId: string, userId: string, token: string ): Promise<Renewal> => {
		const refused = ( reason: string ): Renewal => {
			SecurityLog.app.log( "auth.lease.refused", { user: userId, reason } );
			return { user: null, reason };
		};

		// returns a refusal for a token unknown, of another session, or expired
		const isWellFormed = isToken( token ) || isKey( token );
		const entry = isWellFormed ? await this._find( hashToken( token ) ) : null;
		if( !entry ) {
			return refused( "unknown token" );
		}

		if( entry.sessionId !== sessionId ) {
			return refused( "other session" );
		}

		const isExpired = entry.accessExpires !== null && Date.now( ) > entry.accessExpires;
		if( isExpired ) {
			return refused( "expired" );
		}

		return { user: entry.user, reason: null };
	};

	// ### Internals ############################################################

	/**
	 * Arms the timer of a watched session: at its expiry, pushed back meanwhile, it is
	 * armed again; otherwise its sockets are closed. No timer without expiry.
	 */
	private _arm( sessionId: string, watched: Watched ) {
		// returns for a session that never expires
		if( watched.expires === null ) {
			return;
		}

		// a far expiry is reached in several steps
		const delay = Math.min( Math.max( watched.expires - Date.now( ), 0 ), MAX_TIMER_MS );
		watched.timer = setTimeout( ( ) => {
			const isPushedBack = Date.now( ) < watched.expires;
			if( isPushedBack ) {
				this._arm( sessionId, watched );
			}
			else {
				this._closeSockets( sessionId );
			}
		}, delay );

		// the timers do not keep the process alive
		watched.timer.unref( );
	}

	/**
	 * Closes every socket of the session, and forgets it.
	 */
	private _closeSockets( sessionId: string ) {
		// returns when the session has no socket
		const watched = this._watched.get( sessionId );
		if( !watched ) {
			return;
		}

		clearTimeout( watched.timer );
		this._watched.delete( sessionId );

		// a copy: each close removes its own closer
		for( const close of [...watched.closers] ) {
			close( );
		}
	}

	/**
	 * The guard, as a route filter (POST /stepup, in the unprotected group).
	 */
	private readonly _guardFilter: Filter = ( ctx: Ctx ) => this._authenticate( requestOf( ctx ) );

	/**
	 * The built-in step-up proof: the password of the user, { password } in the body,
	 * checked by the user store for his own login.
	 */
	private readonly _verifyPassword: StepUpVerifier = async ( user, ctx ) => {
		const password = ctx.bodyValue( "password" );
		const id = await this._users.verifyPassword( user.login, password );
		return id === user.id;
	};

	/**
	 * Checks the access token (or API key) of the request and sets its session. Throws a
	 * 401 for a missing, malformed, unknown or expired token.
	 */
	private async _authenticate( req: Request ) {
		// the token of the header: throws a 401 when missing or malformed
		const header = req.headers.authorization ?? "";
		const token = header.startsWith( "Bearer " ) ? header.slice( 7 ) : "";

		const isWellFormed = isToken( token ) || isKey( token );
		if( !isWellFormed ) {
			this._refuse( req.id, header ? "malformed" : "missing" );
		}

		// its session: throws a 401 when unknown or expired
		const entry = await this._find( hashToken( token ) );
		if( !entry ) {
			this._refuse( req.id, "unknown" );
		}

		const isExpired = entry.accessExpires !== null && Date.now( ) > entry.accessExpires;
		if( isExpired ) {
			this._refuse( req.id, "expired" );
		}

		req.session = { id: entry.sessionId, kind: entry.kind, user: requestUser( entry.user, req.id ), stepUpUntil: entry.stepUpUntil };
	}

	/**
	 * The session of an access token and its identity, cached CACHE_MS. null if the
	 * session or the user is unknown.
	 */
	private async _find( accessHash: string ): Promise<Entry> {
		// returns the cached entry while it is fresh
		const now = Date.now( );
		const cached = this._cache.get( accessHash );
		if( cached && cached.expires > now ) {
			return cached;
		}

		// the session, then its user: returns null when one is unknown
		const session = await this._sessions.byAccess( accessHash );
		const user = session ? await this._users.get( session.userId ) : null;

		this._cache.delete( accessHash );
		if( !user ) {
			return null;
		}

		// cached, the newest last
		const entry: Entry = {
			sessionId: session.id,
			kind: session.kind,
			user: Object.freeze( user ),
			accessExpires: session.accessExpires,
			stepUpUntil: session.stepUpUntil,
			expires: now + CACHE_MS,
		};

		dropOldest( this._cache, MAX_CACHED );
		this._cache.set( accessHash, entry );
		return entry;
	}

	/**
	 * The rights of the user: the union of the rights of his groups.
	 */
	private async _rightsOf( user: Identity ): Promise<Set<string>> {
		const rights = new Set<string>( );
		const groups = await this._groupRights( );

		for( const id of user?.groups ?? [] ) {
			for( const right of groups.get( id ) ?? [] ) {
				rights.add( right );
			}
		}

		return rights;
	}

	/**
	 * Every group with its rights, cached CACHE_MS (a few rows: read whole).
	 */
	private async _groupRights( ): Promise<Map<string, string[]>> {
		// returns the cached map while it is fresh
		const now = Date.now( );
		if( this._groups && this._groups.expires > now ) {
			return this._groups.rights;
		}

		const groups = await this._users.groups( );
		const rights = new Map( groups.map( g => [g.id, g.rights] ) );
		this._groups = { rights, expires: now + CACHE_MS };
		return rights;
	}

	/**
	 * Ends the sessions of the user above maxPerUser, the oldest first. Keys are not
	 * counted.
	 */
	private async _dropOldest( userId: string ) {
		// returns when the user has maxPerUser sessions at most
		const all = await this._sessions.ofUser( userId );
		const sessions = all.filter( s => s.kind === "session" );
		const extra = sessions.length - this._maxPerUser;
		if( extra <= 0 ) {
			return;
		}

		const oldest = sessions.sort( ( a, b ) => a.created - b.created ).slice( 0, extra );
		for( const session of oldest ) {
			await this._endSession( session.id );
		}
	}

	/**
	 * Ends a session whose replaced refresh token came back: logged.
	 */
	private async _revokeReused( session: StoredSession ) {
		await this._endSession( session.id );
		SecurityLog.app.log( "auth.session.revoked", { user: session.userId, reason: "refresh token reused" } );
	}

	/**
	 * Removes the session from the store and from the cache, and closes its sockets.
	 */
	private async _endSession( id: string ) {
		await this._sessions.remove( id );
		this._forgetSession( id );
		this._closeSockets( id );
	}

	/**
	 * Forgets the cache entries of the session (its tokens or its step-up changed).
	 */
	private _forgetSession( sessionId: string ) {
		for( const [hash, entry] of this._cache ) {
			if( entry.sessionId === sessionId ) {
				this._cache.delete( hash );
			}
		}
	}

	/**
	 * Forgets the cache entries of the user (his groups changed).
	 */
	private _forgetUser( userId: string ) {
		for( const [hash, entry] of this._cache ) {
			if( entry.user.id === userId ) {
				this._cache.delete( hash );
			}
		}
	}

	/**
	 * A new pair of tokens: what the client receives, and their hashes and expiries.
	 */
	private _pair( now: number ) {
		const access = newToken( );
		const refresh = newToken( );

		const tokens: SessionTokens = { access, refresh, accessExpiresIn: this._accessMs / 1000, refreshExpiresIn: this._refreshMs / 1000 };
		const accessHash: TokenHash = { hash: hashToken( access ), expires: now + this._accessMs };
		const refreshHash: TokenHash = { hash: hashToken( refresh ), expires: now + this._refreshMs };
		return { tokens, access: accessHash, refresh: refreshHash };
	}

	/**
	 * Logs the refusal and throws a 401.
	 */
	private _refuse( requestId: string, reason: string ): never {
		SecurityLog.app.log( "auth.unauthorized", { reason }, requestId );
		throw new HttpError( 401 );
	}
}

// ### Routes ###################################################################

/**
 * Marks the request as slow by design: password hashing takes about 100 ms on purpose,
 * not a slow request (server.ts).
 */
function expectSlow( ctx: Ctx<any> ) {
	requestOf( ctx ).res.locals.expectedSlow = true;
}

/**
 * The routes of the sessions: /login, /refresh, /logout and /stepup.
 */
class AuthEP extends EndPoints {
	/**
	 * Declares the routes, each one with its rate limit.
	 */
	constructor( private readonly _auth: Auth, guard: Filter ) {
		super( );
		this.post( "/login", this.on_login, { need: null, filter: _auth.loginLimiter.filter } );
		this.post( "/refresh", this.on_refresh, { need: null, filter: _auth.refreshLimiter.filter } );

		// behind the guard: a valid session is needed to raise it. no right: the user
		// confirms his own identity
		this.post( "/stepup", this.on_stepup, { need: null, filter: [_auth.loginLimiter.filter, guard] } );
		this.post( "/logout", this.on_logout, { need: null } );
	}

	/**
	 * Opens a session with a login and a password.
	 */
	async on_login( ctx: Ctx<SessionTokens> ) {
		expectSlow( ctx );

		// throws a 429 while the login is blocked
		const login = ctx.bodyValue( "login" );
		this._checkBlocked( ctx, login );

		// throws a 401 when refused
		const tokens = await this._auth.login( login, ctx.bodyValue( "password" ), requestOf( ctx ).id );
		if( !tokens ) {
			throw new HttpError( 401 );
		}

		ctx.json( tokens );
	}

	/**
	 * Raises the session after a proof of identity.
	 */
	async on_stepup( ctx: Ctx ) {
		const user = ctx.session.user;
		expectSlow( ctx );

		// throws a 429 while the login is blocked
		this._checkBlocked( ctx, user.login );

		// throws a 403 when the proof is refused
		const method = ctx.bodyValue( "method", "string", { required: false, default: "password" } );
		if( !await this._auth.stepUpWith( ctx, method ) ) {
			throw new HttpError( 403, "step-up failed" );
		}

		ctx.ok( );
	}

	/**
	 * A new pair of tokens for a refresh token.
	 */
	async on_refresh( ctx: Ctx<SessionTokens> ) {
		// throws a 401 when refused
		const tokens = await this._auth.refresh( ctx.bodyValue( "refresh" ) );
		if( !tokens ) {
			throw new HttpError( 401 );
		}

		ctx.json( tokens );
	}

	/**
	 * Ends the session of the refresh token.
	 */
	async on_logout( ctx: Ctx ) {
		await this._auth.logout( ctx.bodyValue( "refresh" ) );
		ctx.ok( );
	}

	/**
	 * Throws a 429 with Retry-After while the login is blocked after too many failures.
	 */
	private _checkBlocked( ctx: Ctx<any>, login: string ) {
		const wait = this._auth.loginBlockedFor( login );
		if( wait ) {
			refuse( requestOf( ctx ), "login-failures", wait );
		}
	}
}
