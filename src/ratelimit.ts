/**
 *     _____ __
 *    |__   /  / _
 *      /  /  /_| |_
 *     /  /\____   _|
 *    /_____|   |_|
 *
 * @file ratelimit.ts
 * @author Etienne Cochard
 *
 * @copyright (c) 2026 R-libre ingenierie
 *
 * Use of this source code is governed by an MIT-style license
 * that can be found in the LICENSE file or at https://opensource.org/licenses/MIT.
 **/

// Rate limiting, in memory: a counter per key (an IP, a login...) over a fixed window.
//
// Used as a route filter, keyed on the IP:
//
//   const limiter = new RateLimiter( "login", 10, 60_000 );
//   this.post( "/login", this.on_login, { filter: limiter.filter } );
//
// The IP is req.ip: it follows X-Forwarded-For only when trustProxy is set in the
// configuration, otherwise a client could make up its address to escape the limit.
// Above the limit: 429 with a Retry-After header (seconds).

import type { Request } from "express";
import { requestOf } from "./context";
import type { Filter } from "./endpoints";
import { HttpError } from "./http-error";
import { dropOldest } from "./tools";

// keys followed by one limiter: above, the oldest are forgotten (bounds the memory)
const MAX_KEYS = 10_000;

// the hits of one key in its current window
interface Hits {
	count: number;	// hits counted since the start of the window
	reset: number;	// end of the window, ms (Date.now)
}

/**
 * Counts the hits of each key (an IP, a login...) over a fixed window, and refuses
 * them above the limit.
 */
export class RateLimiter {
	private readonly _hits = new Map<string, Hits>( );	// by key, oldest first

	/**
	 * A limiter of max hits per key over windowMs. name is written in the log.
	 */
	constructor( readonly name: string, readonly max: number, readonly windowMs: number ) {
	}

	/**
	 * Counts one hit for the key: 0 if allowed, else the ms to wait.
	 */
	hit( key: string ): number {
		// the hits of the key in its window, if any
		const now = Date.now( );
		const entry = this._current( key, now );

		// a key in its window: one more hit, returns the wait above the limit
		if( entry ) {
			entry.count++;
			const isOver = entry.count > this.max;
			return isOver ? entry.reset - now : 0;
		}

		// a new key opens its window (the whole window to wait with a limit below 1)
		this._makeRoom( now );
		this._hits.set( key, { count: 1, reset: now + this.windowMs } );
		const allowsNone = this.max < 1;
		return allowsNone ? this.windowMs : 0;
	}

	/**
	 * Without counting: 0 if allowed, else the ms to wait.
	 */
	waitFor( key: string ): number {
		const now = Date.now( );
		const entry = this._current( key, now );
		const isFull = entry && entry.count >= this.max;
		return isFull ? entry.reset - now : 0;
	}

	/**
	 * Forgets the key (a successful login clears its failures).
	 */
	reset( key: string ) {
		this._hits.delete( key );
	}

	/**
	 * Route filter keyed on the IP: throws a 429 HttpError above the limit.
	 */
	readonly filter: Filter = ctx => {
		limitIp( this, requestOf( ctx ) );
	};

	/**
	 * The hits of the key in its current window. None for an unknown key, nor once the
	 * window is over (the key is then forgotten).
	 */
	private _current( key: string, now: number ) {
		// returns null once the window is over, after forgetting the key
		const entry = this._hits.get( key );
		const isExpired = entry && entry.reset <= now;
		if( isExpired ) {
			this._hits.delete( key );
			return null;
		}

		return entry;
	}

	/**
	 * Makes room for a new key when the limiter is full: drops the expired keys, then the
	 * oldest ones (Map keeps the insertion order).
	 */
	private _makeRoom( now: number ) {
		// returns while there is room left
		if( this._hits.size < MAX_KEYS ) {
			return;
		}

		// the expired keys first
		for( const [key, entry] of this._hits ) {
			const isExpired = entry.reset <= now;
			if( isExpired ) {
				this._hits.delete( key );
			}
		}

		// then the oldest ones, if still too many
		dropOldest( this._hits, MAX_KEYS );
	}
}

/**
 * Counts one hit for the IP of the request: throws a 429 HttpError above the limit.
 */
export function limitIp( limiter: RateLimiter, req: Request ) {
	const wait = limiter.hit( req.ip ?? "?" );
	if( wait ) {
		refuse( req, limiter.name, wait );
	}
}

/**
 * Throws a 429 HttpError with Retry-After (seconds), so the central error handler
 * answers. Logged as http.ratelimited.
 */
export function refuse( req: Request, name: string, waitMs: number ): never {
	const waitSeconds = Math.ceil( waitMs / 1000 );
	req.res.setHeader( "Retry-After", String( waitSeconds ) );
	req.log?.warn( "http.ratelimited", { limiter: name, ip: req.ip } );
	throw new HttpError( 429 );
}
