/**
 *     _____ __
 *    |__   /  / _
 *      /  /  /_| |_
 *     /  /\____   _|
 *    /_____|   |_|
 *
 * @file paths.ts
 * @author Etienne Cochard
 *
 * @copyright (c) 2026 R-libre ingenierie
 *
 * Use of this source code is governed by an MIT-style license
 * that can be found in the LICENSE file or at https://opensource.org/licenses/MIT.
 **/

// Route paths: checks and helpers shared by the HTTP end points and the WebSocket channels.

// a path is made of segments separated by "/": a literal, or ":name" for a parameter.
// No wildcard, no optional part, no regular expression, no "." or ".." segment
// (a browser normalizes them away: such a route could never be reached)
const SEGMENT_RE = /^(?:[A-Za-z0-9_.~-]+|:[A-Za-z_][A-Za-z0-9_]*)$/;

// the parameters of a path (":name"), all of them
export const PARAM_RE = /:[A-Za-z_][A-Za-z0-9_]*/g;

/**
 * Checks a route path: "/", or "/" followed by valid segments, without a trailing "/".
 * Throws on an invalid path.
 */
export function checkPath( path: string ): void {
	// the root: always valid, returns
	if( path === "/" ) {
		return;
	}

	// every segment checked: throws on an invalid path
	const segments = path.slice( 1 ).split( "/" );
	const isValidSegment = ( s: string ) => SEGMENT_RE.test( s ) && s !== "." && s !== "..";
	const isValid = path.startsWith( "/" ) && !path.endsWith( "/" ) && segments.every( isValidSegment );
	if( !isValid ) {
		throw new Error( `invalid route path "${path}"` );
	}
}

/**
 * Checks a path without parameter: group prefixes and sub-paths (the router of a group
 * could not pass the value to the end points), WebSocket endpoints. Throws otherwise.
 */
export function checkFixedPath( path: string ): void {
	// a valid path: throws otherwise
	checkPath( path );

	// without parameter: throws otherwise
	if( path.includes( ":" ) ) {
		throw new Error( `no parameter accepted in "${path}"` );
	}
}

/**
 * Identifies a route: two paths that differ only by the name of a parameter, or by
 * the case (Express matches paths without case), are the same route.
 */
export function routeKey( method: string, path: string ): string {
	return `${method} ${path.replace( PARAM_RE, ":" ).toLowerCase( )}`;
}

/**
 * Joins a prefix and a path, "/" standing for the prefix itself (or for the path).
 */
export function joinPath( prefix: string, path: string ): string {
	// the path is the prefix itself: returns the prefix
	if( path === "/" ) {
		return prefix;
	}

	// below the root: the path alone
	return prefix === "/" ? path : prefix + path;
}

/**
 * The routes noted by an EndPoints or a Channel: frozen, two routes with the same
 * key (routeKey) are refused.
 */
export class RouteList<R extends object> {
	private readonly _list: R[] = [];				// the routes, in the order of their declaration
	private readonly _keys = new Set<string>( );	// their keys (routeKey)

	/**
	 * Every route, in the order of their declaration.
	 */
	get all( ): readonly R[] {
		return this._list;
	}

	/**
	 * Adds a route, frozen. Throws if a route with the same key is already there.
	 */
	add( key: string, route: R ) {
		// a duplicate: throws
		if( this._keys.has( key ) ) {
			throw new Error( `duplicate route ${key}` );
		}

		// noted, frozen
		this._keys.add( key );
		this._list.push( Object.freeze( route ) );
	}
}
