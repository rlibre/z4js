// The way of a request through a route (guard, need, filters, handler) and the
// answers of the context, on the real server. Plus the types of Ctx.

import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { Channel, EndPoints, HttpError, RouteGroup } from "../src/index";
import type { Auth, Binary, Ctx } from "../src/index";
import { startServer, tempDir } from "./helpers";

// what happened, in order, for the request being tested
const steps: string[] = [];

// an Auth whose guard opens a session for any request, and which grants every right
// but "x/denied", noting what it was asked
const auth = {
	/**
	 * Opens a session for any request.
	 */
	guard( req: any, _res: unknown, next: ( ) => void ) {
		req.session = { id: "s1", user: { id: "u1", login: "bob", groups: [] }, stepUpUntil: 0 };
		next( );
	},

	/**
	 * Notes the right asked; grants it unless it is "x/denied".
	 */
	async hasRight( _user: unknown, right: string ) {
		steps.push( `need ${right}` );
		return right !== "x/denied";
	},
} as unknown as Auth;

const file = join( tempDir( ), "file.txt" );
writeFileSync( file, "content of the file" );

/**
 * A filter that notes its name in the steps.
 */
function filter( name: string ) {
	return ( ) => {
		steps.push( `filter ${name}` );
	};
}

/**
 * A filter that refuses with 418.
 */
function refuse418( ) {
	throw new HttpError( 418 );
}

/**
 * A filter that tries to answer, which is refused.
 */
function answerInFilter( ctx: Ctx ) {
	return ctx.ok( );
}

/**
 * Routes of the tests, without guard.
 */
class TestEP extends EndPoints {
	/**
	 * Declares the routes.
	 */
	constructor( ) {
		super( );
		this.get( "/json", this.on_json, { need: null } );
		this.get( "/empty", ( ) => { }, { need: null } );
		this.get( "/nocontent", this.on_nocontent, { need: null } );
		this.get( "/twice", this.on_twice, { need: null } );
		this.get( "/bin", this.on_bin, { need: null } );
		this.get( "/download", this.on_download, { need: null } );
		this.get( "/missing", this.on_missing, { need: null } );
		this.post( "/body", this.on_body, { need: null } );
	}

	/**
	 * A JSON object with the status 201.
	 */
	on_json( ctx: Ctx<{ a: number }> ) {
		ctx.status( 201 ).json( { a: 1 } );
	}

	/**
	 * Sets the status 204, sends nothing.
	 */
	on_nocontent( ctx: Ctx ) {
		ctx.status( 204 );
	}

	/**
	 * Answers twice: the second one throws.
	 */
	on_twice( ctx: Ctx ) {
		ctx.ok( );
		ctx.ok( );
	}

	/**
	 * Three bytes, with a header.
	 */
	on_bin( ctx: Ctx<Binary> ) {
		return ctx.addHeader( "X-Test", "1" ).send( Buffer.from( [1, 2, 3] ), "application/octet-stream" );
	}

	/**
	 * The test file, as an attachment.
	 */
	on_download( ctx: Ctx<Binary> ) {
		return ctx.download( file, "été.txt" );
	}

	/**
	 * A file that does not exist.
	 */
	on_missing( ctx: Ctx<Binary> ) {
		return ctx.download( file + ".none", "x.txt" );
	}

	/**
	 * What the request carries: its raw body, a header, its session.
	 */
	on_body( ctx: Ctx ) {
		return ctx.json( { raw: ctx.rawBody, header: ctx.header( "x-test" ), session: ctx.session ?? null } );
	}
}

/**
 * Routes behind the guard.
 */
class GuardedEP extends EndPoints {
	/**
	 * Declares the routes, all on the same handler.
	 */
	constructor( ) {
		super( );
		this.get( "/granted", this.on_user, { need: ["a/read", "b/read"], filter: [filter( "1" ), filter( "2" )] } );
		this.get( "/denied", this.on_user, { need: "x/denied", filter: filter( "1" ) } );
		this.get( "/refused-by-filter", this.on_user, { need: null, filter: refuse418 } );
		this.get( "/filter-answers", this.on_user, { need: null, filter: answerInFilter } );
		this.get( "/fn", this.on_user, { need: ctx => ctx.queryValue( "ok", "boolean" ) } );
	}

	/**
	 * Notes its step, answers the login of the session.
	 */
	on_user( ctx: Ctx ) {
		steps.push( "handler" );
		ctx.json( { user: ctx.session.user.login } );
	}
}

/**
 * WebSocket endpoints: their need is checked when the ticket is asked.
 */
class TestChannel extends Channel {
	/**
	 * Declares the endpoints.
	 */
	constructor( ) {
		super( );
		this.route( "/granted", ( ) => { }, { need: "a/read" } );
		this.route( "/denied", ( ) => { }, { need: "x/denied" } );
	}
}

const open = RouteGroup.unprotected( "/open" ).add( "/", new TestEP( ) );
const api = RouteGroup.guarded( "/api", auth ).add( "/", new GuardedEP( ) ).add( "/ws", new TestChannel( ) );
const server = await startServer( [open, api] );

describe( "declaration", ( ) => {
	it( "refuses a route without need", ( ) => {
		/**
		 * A route without need.
		 */
		class NoNeed extends EndPoints {
			/**
			 * Declares the route: throws.
			 */
			constructor( ) {
				super( );
				this.get( "/x", ( ) => { }, {} as any );
			}
		}

		assert.throws( ( ) => new NoNeed( ), /need expected/ );
	} );

	it( "refuses an empty list of rights", ( ) => {
		/**
		 * A route with an empty list of rights.
		 */
		class Empty extends EndPoints {
			/**
			 * Declares the route: throws.
			 */
			constructor( ) {
				super( );
				this.get( "/x", ( ) => { }, { need: [] } );
			}
		}

		assert.throws( ( ) => new Empty( ), /invalid need/ );
	} );

	it( "refuses a right in an unprotected group, even as a function", ( ) => {
		assert.throws( ( ) => RouteGroup.unprotected( "/bad" ).add( "/", new GuardedEP( ) ), /is unprotected/ );
	} );

	it( "refuses a WebSocket endpoint without need, or with a right in an unprotected group", ( ) => {
		/**
		 * A WebSocket endpoint without need.
		 */
		class NoNeed extends Channel {
			/**
			 * Declares the endpoint: throws.
			 */
			constructor( ) {
				super( );
				this.route( "/x", ( ) => { }, {} as any );
			}
		}

		assert.throws( ( ) => new NoNeed( ), /need expected/ );
		assert.throws( ( ) => RouteGroup.unprotected( "/bad" ).add( "/", new TestChannel( ) ), /is unprotected/ );
	} );

	it( "refuses a guarded group without auth", ( ) => {
		assert.throws( ( ) => RouteGroup.guarded( "/bad", null ), /auth expected/ );
	} );
} );

describe( "way of a request", ( ) => {
	it( "need, then the filters in order, then the handler", async ( ) => {
		steps.length = 0;
		const r = await server.call( "GET", "/api/granted" );
		assert.equal( r.status, 200 );
		assert.deepEqual( r.body, { user: "bob" } );
		assert.deepEqual( steps, ["need a/read", "need b/read", "filter 1", "filter 2", "handler"] );
	} );

	it( "a refused need stops before the filters (403)", async ( ) => {
		steps.length = 0;
		const r = await server.call( "GET", "/api/denied" );
		assert.equal( r.status, 403 );
		assert.deepEqual( steps, ["need x/denied"] );
	} );

	it( "a filter refuses by throwing", async ( ) => {
		steps.length = 0;
		const r = await server.call( "GET", "/api/refused-by-filter" );
		assert.equal( r.status, 418 );
		assert.deepEqual( steps, [] );
	} );

	it( "a filter cannot answer: server error, the handler does not run", async ( ) => {
		steps.length = 0;
		const r = await server.call( "GET", "/api/filter-answers" );
		assert.equal( r.status, 500 );
		assert.deepEqual( steps, [] );
	} );

	it( "a WebSocket ticket is given only with the need of its endpoint", async ( ) => {
		const granted = await server.call( "POST", "/api/ws/granted" );
		assert.equal( granted.status, 200 );
		assert.ok( granted.body.ticket );

		const denied = await server.call( "POST", "/api/ws/denied" );
		assert.equal( denied.status, 403 );
	} );

	it( "a need function decides alone", async ( ) => {
		const allowed = await server.call( "GET", "/api/fn?ok=1" );
		assert.equal( allowed.status, 200 );

		const refused = await server.call( "GET", "/api/fn?ok=0" );
		assert.equal( refused.status, 403 );
	} );
} );

describe( "answers", ( ) => {
	it( "json with its status", async ( ) => {
		const r = await server.call( "GET", "/open/json" );
		assert.equal( r.status, 201 );
		assert.deepEqual( r.body, { a: 1 } );
	} );

	it( "nothing sent: 200 or the status set, empty body", async ( ) => {
		const empty = await server.call( "GET", "/open/empty" );
		assert.equal( empty.status, 200 );
		assert.equal( empty.text, "" );

		const noContent = await server.call( "GET", "/open/nocontent" );
		assert.equal( noContent.status, 204 );
	} );

	it( "the second answer throws, the first one is kept", async ( ) => {
		const r = await server.call( "GET", "/open/twice" );
		assert.equal( r.status, 200 );
		assert.deepEqual( r.body, {} );
	} );

	it( "send: data, type and headers", async ( ) => {
		const r = await server.call( "GET", "/open/bin" );
		assert.equal( r.status, 200 );
		assert.equal( r.headers.get( "content-type" ), "application/octet-stream" );
		assert.equal( r.headers.get( "x-test" ), "1" );
		assert.equal( r.text, "\x01\x02\x03" );
	} );

	it( "download: the file as an attachment, 404 when missing", async ( ) => {
		const r = await server.call( "GET", "/open/download" );
		assert.equal( r.status, 200 );
		assert.equal( r.text, "content of the file" );
		assert.match( r.headers.get( "content-disposition" ), /attachment/ );

		const missing = await server.call( "GET", "/open/missing" );
		assert.equal( missing.status, 404 );
	} );

	it( "reads the request: body, header, no session without guard", async ( ) => {
		const r = await server.call( "POST", "/open/body", { body: { z: 1 }, headers: { "x-test": "yo" } } );
		assert.deepEqual( r.body, { raw: { z: 1 }, header: "yo", session: null } );
	} );
} );

/**
 * Never called: checked by the compiler (npm run typecheck).
 */
export function types( ctx: Ctx<{ a: number }>, bin: Ctx<Binary>, any: Ctx ) {
	// accepted: typed values, the answer of the type, a Ctx<Binary> that sends
	const state: "open" | "closed" = ctx.queryValue( "state", "enum", { values: ["open", "closed"] } );
	const ids: number[] = ctx.queryValue( "ids", "integer[]" );
	ctx.json( { a: 1 } );
	bin.send( "x", "text/plain" );
	void state;
	void ids;

	// refused by the compiler
	// @ts-expect-error enum without values
	ctx.queryValue( "state", "enum" );
	// @ts-expect-error not the type of the answer
	ctx.json( { b: 1 } );
	// @ts-expect-error only a Ctx<Binary> sends
	ctx.send( "x", "text/plain" );
	// @ts-expect-error nor an untyped Ctx
	any.send( "x", "text/plain" );
	// @ts-expect-error a Ctx<Binary> cannot json
	bin.json( {} );
}
