/**
 *     _____ __
 *    |__   /  / _
 *      /  /  /_| |_
 *     /  /\____   _|
 *    /_____|   |_|
 *
 * @file rights.ts
 * @author Etienne Cochard
 *
 * @copyright (c) 2026 R-libre ingenierie
 *
 * Use of this source code is governed by an MIT-style license
 * that can be found in the LICENSE file or at https://opensource.org/licenses/MIT.
 **/

// Rights and the need of a route.
//
// A user belongs to groups, a group carries rights ("resource/action"). A right is
// granted by the same right, by "*" (everything) or by "resource/*" (any action on the
// resource). The joker is accepted at the end only, behind a "/": a "*/read" would
// otherwise grant everything.
//
// Each route declares its need ( { need: "bed/read" } ), checked with the Auth of its
// guarded group before anything else of the route.

import type { Auth } from "./auth";
import type { Ctx, Handler } from "./context";
import { HttpError } from "./http-error";
import { isArray, isString } from "./tools";

// ### Need #####################################################################

/**
 * The right(s) a route (HTTP or WebSocket) needs, checked before anything else of the
 * route (403 otherwise): one right, several (all of them), or a function for what
 * rights cannot say (the owner of a record...). Checked with the Auth of the group:
 * guarded groups only (a check without a session is a filter). null: no right needed,
 * said explicitly (required in every route).
 */
export type Need = string | readonly string[] | ( ( ctx: Ctx<any> ) => boolean | Promise<boolean> );

/**
 * Checks the need of a route when it is declared: present (TypeScript lets null pass
 * anywhere without strictNullChecks: the key itself is checked), a right, a non empty
 * list of rights, a function, or null. Throws otherwise.
 */
export function checkNeed( key: string, options: { need?: Need } ) {
	// throws without the key need
	const hasNeed = !!options && Object.hasOwn( options, "need" );
	if( !hasNeed ) {
		throw new Error( `route ${key}: need expected (null for no right)` );
	}

	// throws on anything but null, a function, a right or a non empty list of rights
	const { need } = options;
	const isRight = ( r: unknown ) => isString( r ) && r !== "";
	const isRightList = isArray( need ) && need.length > 0 && need.every( isRight );
	const isValid = need === null || typeof need === "function" || isRight( need ) || isRightList;
	if( !isValid ) {
		throw new Error( `invalid need for route ${key}` );
	}
}

/**
 * The need of a route as its first step: throws a 403 unless granted.
 */
export function needStep( need: Need, auth: Auth ): Handler {
	// a function decides alone
	if( typeof need === "function" ) {
		return async ( ctx: Ctx ) => {
			if( !await need( ctx ) ) {
				throw new HttpError( 403 );
			}
		};
	}

	// rights, in order: the first refusal throws (logged once by hasRight)
	const rights = isString( need ) ? [need] : need;
	return async ( ctx: Ctx ) => {
		for( const right of rights ) {
			if( !await auth.hasRight( ctx.session.user, right ) ) {
				throw new HttpError( 403 );
			}
		}
	};
}

// ### Rights ###################################################################

/**
 * True if the right is granted by the set: the same right, "*", or "resource/*".
 */
export function rightMatches( rights: ReadonlySet<string>, right: string ): boolean {
	// the same right, or everything
	if( rights.has( right ) || rights.has( "*" ) ) {
		return true;
	}

	// a joker on the resource of the right
	for( const r of rights ) {
		const isJoker = r.endsWith( "/*" ) && right.startsWith( r.slice( 0, -1 ) );
		if( isJoker ) {
			return true;
		}
	}

	return false;
}

// ### User of a request ########################################################

// the request id, hidden on the user object of a request
const REQUEST_ID = Symbol( "z4js.request" );

/**
 * The user object of one request: a copy of the user (own properties, so that
 * ctx.json( ctx.session.user ) shows them), carrying the id of this request only
 * (hidden, for the security log). Called by the guard.
 */
export function requestUser<U extends object>( user: U, requestId?: string ): U {
	const copy = { ...user };
	Object.defineProperty( copy, REQUEST_ID, { value: requestId } );
	return Object.freeze( copy );
}

/**
 * The request id carried by the user object of a request, undefined otherwise.
 */
export function requestIdOf( user: unknown ): string {
	const isObject = !!user && typeof user === "object";
	return isObject ? ( user as Record<symbol, string> )[REQUEST_ID] : undefined;
}
