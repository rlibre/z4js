/**
 *     _____ __
 *    |__   /  / _
 *      /  /  /_| |_
 *     /  /\____   _|
 *    /_____|   |_|
 *
 * @file endpoints.ts
 * @author Etienne Cochard
 *
 * @copyright (c) 2026 R-libre ingenierie
 *
 * Use of this source code is governed by an MIT-style license
 * that can be found in the LICENSE file or at https://opensource.org/licenses/MIT.
 **/

// End points (the HTTP routes of a domain), and groups of routes.
//
// An EndPoints object only NOTES its routes (method, path, handler, options): it touches
// neither Express nor the configuration, so it can safely be created at import time.
// Routes reach Express only through a RouteGroup, mounted by z4js in the main.
//
//   this.del( "/item/:id", this.on_delete, { need: "notes/delete", filter: Auth.stepUp } );
//
// The way of a request through a route of a group:
//
// 1. the rate limit of all the groups (server.ts), then the guard of a guarded group:
//    401 without a valid session, which it sets (ctx.session) otherwise.
// 2. need, with the Auth of the group: 403 at the first right refused. Before the
//    filters, so that no step-up is asked from who has no right. Every route declares
//    it, null for no right: a forgotten check is refused at the declaration. In an
//    unprotected group, need is null, even as a function (which needs no Auth): need
//    is about the rights of a user, and there is no user there. A check made without
//    a session (signature of a webhook...) is a filter. Refused at startup (add).
// 3. the filters, in order: a refusal throws.
// 4. the handler, with a context of its own (context.ts). a step that throws ends the
//    route: the central error handler answers (http-handlers.ts).
// 5. nothing sent by the handler: the status set by ctx.status, empty body.

import { Router } from "express";
import type { Auth } from "./auth";
import { runRoute } from "./context";
import type { Ctx, Handler } from "./context";
import { checkFixedPath, checkPath, joinPath, routeKey, RouteList } from "./paths";
import { checkNeed, needStep } from "./rights";
import type { Need } from "./rights";
import { isArray } from "./tools";
import { Channel, TicketStore } from "./ws";
import type { WSRouteDef } from "./ws";

// the HTTP methods of a route
export type Method = "get" | "post" | "put" | "patch" | "delete";

// may be async: refuses by throwing an HttpError (Sessions.stepUp, RateLimiter.filter...)
export type Filter = ( ctx: Ctx<any> ) => unknown;

/**
 * The options of a route.
 */
export interface RouteOptions {
	need: Need;								// required: the rights needed, null for none (see the header)
	filter?: Filter | readonly Filter[];	// run in order, after the need
}

/**
 * A route noted by an EndPoints object.
 */
export interface RouteDef {
	readonly method: Method;				// HTTP method
	readonly path: string;					// path inside the end points, may hold parameters
	readonly handler: Handler;				// bound to its end points object
	readonly need: Need;					// the rights needed, null for none
	readonly filters: readonly Filter[];	// run in order, after the need
}

/**
 * Base class of the HTTP end points of a domain: notes its routes, one method per
 * route, which receives the context of the request (see context.ts). Mounted by a
 * RouteGroup.
 */
export class EndPoints {
	private readonly _list = new RouteList<RouteDef>( );	// the routes, in the order of their declaration

	/**
	 * Every route, in the order of their declaration.
	 */
	get routes(): readonly RouteDef[] {
		return this._list.all;
	}

	/**
	 * Notes a GET route. Throws on an invalid path, a missing need or a duplicate route.
	 */
	get( url: string, handler: Handler, options: RouteOptions ) {
		this.route( "get", url, handler, options );
	}

	/**
	 * Notes a POST route. Throws on an invalid path, a missing need or a duplicate route.
	 */
	post( url: string, handler: Handler, options: RouteOptions ) {
		this.route( "post", url, handler, options );
	}

	/**
	 * Notes a PUT route. Throws on an invalid path, a missing need or a duplicate route.
	 */
	put( url: string, handler: Handler, options: RouteOptions ) {
		this.route( "put", url, handler, options );
	}

	/**
	 * Notes a PATCH route. Throws on an invalid path, a missing need or a duplicate route.
	 */
	patch( url: string, handler: Handler, options: RouteOptions ) {
		this.route( "patch", url, handler, options );
	}

	/**
	 * Notes a DELETE route. Throws on an invalid path, a missing need or a duplicate route.
	 */
	del( url: string, handler: Handler, options: RouteOptions ) {
		this.route( "delete", url, handler, options );
	}

	/**
	 * Notes a route. Throws on an invalid path, a missing need or a duplicate route.
	 */
	protected route( method: Method, url: string, handler: Handler, options: RouteOptions ) {
		// the path and the need: throws on an invalid path, or without a need
		checkPath( url );

		const key = routeKey( method, url );
		checkNeed( key, options );

		// the filters, as a list
		const { need, filter } = options;

		let filters: readonly Filter[];
		if( filter === undefined ) {
			filters = [];
		}
		else if( isArray( filter ) ) {
			filters = filter;
		}
		else {
			filters = [filter as Filter];
		}

		// noted: throws on a duplicate route. handlers are written as methods and given
		// unbound: they run with the end points object as "this"
		this._list.add( key, { method, path: url, handler: handler.bind( this ) as Handler, need, filters } );
	}
}

// ### Route groups ############################################################

/**
 * A route of a group, for the startup log.
 */
export interface RouteInfo {
	method: Method | "ws";	// HTTP method, or "ws" for a WebSocket endpoint
	path: string;			// full path, prefix included
	guarded: boolean;		// behind the guard of the group
}

/**
 * A prefix, the end points and channels mounted under it (each one on its own
 * sub-path), and whether a guard runs first. The two constructors make the choice
 * explicit: an unprotected group stands out in the main.
 *
 *   RouteGroup.guarded( "/api/v1", auth )
 *       .add( "/bed", bedEP )                // -> /api/v1/bed/all, /api/v1/bed/item/:id...
 *       .add( "/live", liveChannel );        // Channel: see ws.ts
 *
 * In a guarded group, each WebSocket endpoint also gets a POST route on the same path
 * that issues its one-time tickets (behind the guard, like every route of the group).
 */
export class RouteGroup {
	// the mounted end points and channels, with their path inside the group
	private readonly _entries: { path: string, target: EndPoints | Channel }[] = [];
	private readonly _keys = new Set<string>( );	// keys of the routes of the group (routeKey, inside the group)
	private readonly _tickets: TicketStore;			// one-time tickets of the channels, null in an unprotected group

	/**
	 * Private: a group is made by RouteGroup.guarded or RouteGroup.unprotected. Throws on
	 * an invalid prefix.
	 */
	private constructor(
		readonly prefix: string,			// mount path of the group, without parameter
		private readonly _auth: Auth		// its guard runs before every route, it checks the needs; null in an unprotected group
	) {
		// throws on an invalid prefix, or one with a parameter
		checkFixedPath( prefix );

		// the tickets of the channels, only behind the guard
		this._tickets = _auth ? new TicketStore( ) : null;
	}

	/**
	 * A group whose every route runs behind the guard of auth (session check), which also
	 * checks the needs of its routes. Throws without an auth.
	 */
	static guarded( prefix: string, auth: Auth ): RouteGroup {
		// throws without an auth
		if( !auth ) {
			throw new Error( `guarded group ${prefix}: auth expected` );
		}

		return new RouteGroup( prefix, auth );
	}

	/**
	 * A group with no control at all: for login, health, signed webhooks... No route may
	 * need a right.
	 */
	static unprotected( prefix: string ): RouteGroup {
		return new RouteGroup( prefix, null );
	}

	/**
	 * Mounts the end points or the channel on path, inside the group ("/" for the group
	 * prefix itself). The same object may be added to several groups (api/v1 and
	 * api/v2). Throws on an invalid path, a route already in the group, or a right in an
	 * unprotected group.
	 */
	add( path: string, target: EndPoints | Channel ): this {
		// throws on an invalid path, or one with a parameter
		checkFixedPath( path );

		// reserves the key of a new route: throws on a route already in the group
		const added = new Set<string>( );
		const reserve = ( method: string, routePath: string ) => {
			const key = routeKey( method, joinPath( path, routePath ) );
			const isDuplicate = this._keys.has( key ) || added.has( key );
			if( isDuplicate ) {
				throw new Error( `duplicate route ${key} in group ${this.prefix}` );
			}

			added.add( key );
		};

		// the routes of the target: a channel has its sockets and, in a guarded group, the
		// POST of their tickets. throws on a duplicate, or on a right in an unprotected group
		if( target instanceof Channel ) {
			for( const route of target.routes ) {
				reserve( "ws", route.path );
				this._checkRight( "ws", joinPath( path, route.path ), route.need );
				if( this._tickets ) {
					reserve( "post", route.path );
				}
			}
		}
		else {
			for( const route of target.routes ) {
				reserve( route.method, route.path );
				this._checkRight( route.method, joinPath( path, route.path ), route.need );
			}
		}

		// all accepted: the keys and the target are noted
		added.forEach( k => this._keys.add( k ) );
		this._entries.push( { path, target } );
		return this;
	}

	/**
	 * Every route of the group, full paths, for the startup log: the whole exposed
	 * surface, in one place.
	 */
	list(): RouteInfo[] {
		const guarded = !!this._auth;
		const full = ( path: string ) => joinPath( this.prefix, path );

		// the HTTP routes
		const httpRoutes: RouteInfo[] = this._mounted( EndPoints ).map( ( { path, route } ) => ( { method: route.method, path: full( path ), guarded } ) );

		// the sockets, each one with the POST of its tickets in a guarded group
		const socketRoutes = this._mounted( Channel ).flatMap( ( { path } ) => {
			const ws: RouteInfo = { method: "ws", path: full( path ), guarded };
			if( !this._tickets ) {
				return [ws];
			}

			const ticket: RouteInfo = { method: "post", path: full( path ), guarded };
			return [ws, ticket];
		} );

		return [...httpRoutes, ...socketRoutes];
	}

	/**
	 * The Express router of the group, to be mounted on the prefix:
	 * app.use( group.prefix, group.toRouter( ) ).
	 */
	toRouter(): Router {
		// the guard first, before every route
		const router = Router( );

		if( this._auth ) {
			router.use( this._auth.guard );
		}

		// the HTTP routes: need, filters, then handler
		for( const { path, route } of this._mounted( EndPoints ) ) {
			const steps = this._steps( route.need, route.filters, route.handler );
			router.route( path )[route.method]( ( req, res ) => runRoute( req, res, steps ) );
		}

		// the POST of the tickets: the guard has set the session, the ticket carries it to
		// the socket. the need of the endpoint is checked here: no right, no ticket, no
		// socket. a full ticket store throws a 503 HttpError. with a lease, renewIn tells
		// the client when to renew (half the lease, seconds)
		if( this._tickets ) {
			for( const { path, route } of this._mounted( Channel ) ) {
				const endpoint = joinPath( this.prefix, path );
				const issue = ( ctx: Ctx<{ ticket: string, renewIn?: number }> ) => {
					const ticket = this._tickets.issue( endpoint, ctx.session );
					if( !route.leaseMs ) {
						return ctx.json( { ticket } );
					}

					const renewIn = Math.floor( route.leaseMs / 2000 );
					return ctx.json( { ticket, renewIn } );
				};

				const steps = this._steps( route.need, [], issue );
				router.post( path, ( req, res ) => runRoute( req, res, steps ) );
			}
		}

		return router;
	}

	/**
	 * The steps of a route after the guard (run by the router): need, filters, handler.
	 * The need comes first: no step-up asked from who has no right.
	 */
	private _steps( need: Need, filters: readonly Filter[], handler: Handler ): Handler[] {
		const needSteps = need ? [needStep( need, this._auth )] : [];
		return [...needSteps, ...filters, handler];
	}

	/**
	 * Throws on a right in an unprotected group: refused at startup, there is no user
	 * there.
	 */
	private _checkRight( method: string, path: string, need: Need ) {
		const isUnprotectedRight = need && !this._auth;
		if( isUnprotectedRight ) {
			throw new Error( `route ${routeKey( method, path )} needs a right: group ${this.prefix} is unprotected (need: null; a check without session is a filter)` );
		}
	}

	/**
	 * The WebSocket endpoints, full paths, for createUpgradeHandler (ws.ts).
	 */
	sockets( ): { path: string, route: WSRouteDef, tickets: TicketStore, auth: Auth }[] {
		return this._mounted( Channel ).map( ( { path, route } ) => ( { path: joinPath( this.prefix, path ), route, tickets: this._tickets, auth: this._auth } ) );
	}

	/**
	 * Every route of the given kind of target, with its path inside the group (target
	 * path + route path).
	 */
	private _mounted<R extends { path: string }>( kind: new ( ) => { routes: readonly R[] } ): { path: string, route: R }[] {
		return this._entries.flatMap( entry => {
			// another kind of target: none
			if( !( entry.target instanceof kind ) ) {
				return [];
			}

			return entry.target.routes.map( route => ( { path: joinPath( entry.path, route.path ), route } ) );
		} );
	}
}
