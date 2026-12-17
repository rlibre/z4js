/**
 *     _____ __
 *    |__   /  / _
 *      /  /  /_| |_
 *     /  /\____   _|
 *    /_____|   |_|
 *
 * @file stores.ts
 * @author Etienne Cochard
 *
 * @copyright (c) 2026 R-libre ingenierie
 *
 * Use of this source code is governed by an MIT-style license
 * that can be found in the LICENSE file or at https://opensource.org/licenses/MIT.
 **/

// The two providers of Auth: UserStore (the users and their groups) and SessionStore
// (the sessions and the API keys). They store and find, they decide nothing: tokens,
// expiry, rotation, theft detection, rights and step-up stay in Auth.
//
// z4js provides UserManager and SessionManager; an application may write its own
// (users in an existing database, LDAP...). The conformance suite of
// @r-libre/z4js/testing checks a provider against these contracts.
//
// Dates are exchanged in milliseconds (Date.now( )): the implementation converts.

// ### Identity and session #####################################################

/**
 * The identity of a user, as z4js keeps it in the session and gives it to the routes
 * (ctx.session.user) and to the sockets. Flat data, frozen and copied for each
 * request. The application adds its own fields by declaration merging.
 */
export interface Identity {
	id: string;			// opaque: a UUID, "42"... whatever the provider uses
	login: string;		// the name the user logs in with: key of the failure counter
	groups: string[];	// the ids of the groups of the user
}

/**
 * The session of a guarded request (ctx.session).
 */
export interface Session {
	id: string;					// id of the stored session
	kind: "session" | "key";	// a login session, or an API key (never raised by a step-up)
	user: Identity;				// the identity, a copy for this request
	stepUpUntil: number;		// end of the step-up, ms (0: none)
}

/**
 * A group and its rights ("resource/action").
 */
export interface Group {
	id: string;			// as stored in Identity.groups
	name: string;		// for the administration screens
	rights: string[];	// "notes/read", "notes/*", "*"...
}

// ### UserStore ################################################################

/**
 * The users of the application and their groups.
 */
export interface UserStore {
	/**
	 * The identity of the user, null if unknown or disabled (then the guard answers 401).
	 */
	get( id: string ): Promise<Identity>;

	/**
	 * The id of the user if the password is right, null otherwise (unknown login, wrong
	 * password, account without local password). A provider that keeps hashes calls
	 * verifyPassword of z4js, which takes the same time for an unknown login.
	 */
	verifyPassword( login: string, password: string ): Promise<string>;

	/**
	 * Every group with its rights.
	 */
	groups( ): Promise<Group[]>;

	/**
	 * Gives the user these groups (replaces the previous ones). Optional: absent when the
	 * groups are managed elsewhere (LDAP directory). Called by auth.setGroups, which first
	 * checks that the actor may give them.
	 */
	setGroups?( userId: string, groupIds: string[] ): Promise<void>;
}

// ### SessionStore #############################################################

/**
 * What a session (or an API key, a permanent session) holds. Hashes are the SHA-256 of
 * the tokens, never the tokens.
 */
export interface StoredSession {
	id: string;						// UUID
	userId: string;					// Identity.id
	created: number;				// ms
	kind: "session" | "key";		// a key has no refresh token
	label: string;					// keys only ("billing server"), null for a session
	accessHash: string;				// unique
	accessExpires: number;			// ms, null for a key without expiry
	refreshHash: string;			// unique, null for a key
	refreshExpires: number;			// ms, null for a key
	previousRefreshHash: string;	// the refresh token replaced by the last rotation, null before
	stepUpUntil: number;			// ms, 0 if never raised
}

/**
 * A session as listed for a user: without its hashes.
 */
export type SessionInfo = Omit<StoredSession, "accessHash" | "refreshHash" | "previousRefreshHash">;

/**
 * The new tokens of a rotation.
 */
export interface RotatedTokens {
	accessHash: string;		// the new access token
	accessExpires: number;	// ms
	refreshHash: string;	// the new refresh token
	refreshExpires: number;	// ms
}

/**
 * The sessions and the API keys.
 */
export interface SessionStore {
	/**
	 * Stores a new session. Throws if one of its hashes is already stored.
	 */
	insert( session: StoredSession ): Promise<void>;

	/**
	 * The session of an access token hash, null if unknown.
	 */
	byAccess( hash: string ): Promise<StoredSession>;

	/**
	 * The session whose current OR previous refresh token has this hash, null if
	 * unknown: Auth compares, and decides whether it is a reuse.
	 */
	byRefresh( hash: string ): Promise<StoredSession>;

	/**
	 * Replaces the tokens only if the current refresh hash is still expectedRefreshHash,
	 * and keeps it as the previous one. False otherwise (another rotation came first),
	 * even under simultaneous calls.
	 */
	rotate( id: string, expectedRefreshHash: string, tokens: RotatedTokens ): Promise<boolean>;

	/**
	 * Raises the session until this time (ms).
	 */
	setStepUp( id: string, until: number ): Promise<void>;

	/**
	 * Removes the session (or key); nothing if unknown.
	 */
	remove( id: string ): Promise<void>;

	/**
	 * The sessions and keys of the user, without their hashes.
	 */
	ofUser( userId: string ): Promise<SessionInfo[]>;

	/**
	 * Removes the sessions whose refresh token expired before now, and the expired keys.
	 */
	purge( now: number ): Promise<void>;
}
