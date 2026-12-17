/**
 *     _____ __
 *    |__   /  / _
 *      /  /  /_| |_
 *     /  /\____   _|
 *    /_____|   |_|
 *
 * @file context.ts
 * @author Etienne Cochard
 *
 * @copyright (c) 2026 R-libre ingenierie
 *
 * Use of this source code is governed by an MIT-style license
 * that can be found in the LICENSE file or at https://opensource.org/licenses/MIT.
 **/

// The context of one HTTP request, the only thing a handler receives: it reads the
// values of the request and sends the answer. Express (req, res) stays hidden.
//
//   on_item( ctx: Ctx<Note> ) {                  // T: type of the JSON answer
//       const id = ctx.paramValue( "id", "uuid" );
//       ctx.json( note );
//   }
//
// A handler that ends without answering: z4js sends the status set by ctx.status
// with an empty body (200 without status, a warning in debug).

import type { Request, Response } from "express";
import { HttpError } from "./http-error";
import { getParam } from "./params";
import type { ArgType, ArgTypes, EnumMode, ParamMode, ShapeMode, ValueType } from "./params";
import type { Session } from "./stores";
import { receiveFiles } from "./uploads";
import type { FileSpec, FilesOptions, UploadedFile } from "./uploads";
import { isIntNumber } from "./tools";

// app setting: true in debug (set by serve)
export const DEBUG_SETTING = "z4js.debug";

// brand of the Binary type: exists for the compiler only, never at run time
declare const BINARY: unique symbol;

/**
 * Marker type of a binary answer: only a Ctx<Binary> may send( ) or download( ), and
 * it cannot json( ).
 */
export interface Binary {
	readonly [BINARY]: true;	// brand only, never set
}

// may be async: one step of a route (need, filter or handler)
export type Handler = ( ctx: Ctx<any> ) => unknown;

// internal to z4js (not exported by index.ts): the Express request behind a context,
// and the run of a route. Only the code of the class body can read the true private
// fields (#) of Ctx: these two functions are written there, in its static block, and
// stored here. A public static or a TS "private" member would have been reachable by
// the application, with a cast.
export let requestOf: ( ctx: Ctx<any> ) => Request;
export let runRoute: ( req: Request, res: Response, steps: readonly Handler[] ) => Promise<void>;

/**
 * The context of one request (see the header): reads the values of the request, sends
 * the answer.
 */
export class Ctx<T = unknown> {
	// makes Ctx invariant in T: a Ctx<Note> is neither a Ctx<Binary> nor a Ctx
	private declare readonly _answerType: ( value: T ) => T;

	// req and res are true private fields (#): out of reach of the application, even
	// with a cast, so that a handler never touches Express directly
	readonly #req: Request;		// the Express request
	readonly #res: Response;	// the Express response
	private _status = 0;		// set by status( ), 0 for none (200)
	// answer started (not res.headersSent: a download sends its headers later)
	private _sent = false;
	private _answering = false;	// false while the need and the filters run: they cannot answer

	/**
	 * Writes requestOf and runRoute (see above) in the class body, the only code that can
	 * read #req. Only assigns them: nothing runs at import beyond the declaration.
	 */
	static {
		requestOf = ctx => ctx.#req;
		runRoute = ( req, res, steps ) => new Ctx( req, res )._run( steps );
	}

	/**
	 * Private: a context is made by runRoute only.
	 */
	private constructor( req: Request, res: Response ) {
		this.#req = req;
		this.#res = res;
	}

	// ### Request ##############################################################

	/**
	 * The session, set by the guard of a guarded group, null otherwise. Read only.
	 */
	get session( ): Readonly<Session> {
		return this.#req.session;
	}

	/**
	 * The IP of the client: follows X-Forwarded-For only when trustProxy is set (see
	 * server.ts).
	 */
	get ip( ): string {
		return this.#req.ip;
	}

	/**
	 * The JSON body, as decoded (the text fields after filesOf).
	 */
	get rawBody( ): unknown {
		return this.#req.body;
	}

	/**
	 * The value of a request header, undefined if absent.
	 */
	header( name: string ): string {
		return this.#req.get( name );
	}

	/**
	 * One route parameter (/item/:id), converted and validated according to its type: a
	 * bad or missing value throws a 400 that names the parameter (never its value).
	 * "enum" has its own signature: its values are required (EnumMode).
	 */
	paramValue<const V extends readonly string[]>( name: string, type: "enum", mode: EnumMode<V> ): V[number];
	paramValue<K extends Exclude<ArgType, "enum"> = "string">( name: string, type?: K, mode?: ValueType ): ArgTypes[K];
	paramValue( name: string, type?: ArgType, mode?: ValueType ): unknown {
		return getParam( this.#req.params, name, type ?? "string", mode );
	}

	/**
	 * One member of the body, converted and validated like paramValue. An "object" or
	 * "object[]" checked by a Shape is typed by the shape (ShapeMode).
	 */
	bodyValue<T>( name: string, type: "object", mode: ShapeMode<T> ): T;
	bodyValue<T>( name: string, type: "object[]", mode: ShapeMode<T> ): T[];
	bodyValue<const V extends readonly string[]>( name: string, type: "enum", mode: EnumMode<V> ): V[number];
	bodyValue<K extends Exclude<ArgType, "enum"> = "string">( name: string, type?: K, mode?: ValueType ): ArgTypes[K];
	bodyValue( name: string, type?: ArgType, mode?: ParamMode ): unknown {
		return getParam( this.#req.body, name, type ?? "string", mode );
	}

	/**
	 * One value of the query string (?a=1&b=2), converted and validated like paramValue.
	 */
	queryValue<const V extends readonly string[]>( name: string, type: "enum", mode: EnumMode<V> ): V[number];
	queryValue<K extends Exclude<ArgType, "enum"> = "string">( name: string, type?: K, mode?: ValueType ): ArgTypes[K];
	queryValue( name: string, type?: ArgType, mode?: ValueType ): unknown {
		return getParam( this.#req.query, name, type ?? "string", mode );
	}

	/**
	 * The files of a multipart body, by field, as declared in spec: anything else is
	 * refused. The text fields become the body (bodyValue). See uploads.ts.
	 */
	filesOf<F extends string>( spec: Record<F, FileSpec>, options?: FilesOptions ): Promise<Record<F, UploadedFile>> {
		return receiveFiles( this.#req, this.#res, spec, options );
	}

	// ### Answer ###############################################################

	/**
	 * Sets the status of the answer (chainable).
	 */
	status( code: number ): this {
		this._status = code;
		return this;
	}

	/**
	 * Adds a header to the answer (chainable).
	 */
	addHeader( name: string, value: string ): this {
		this.#res.append( name, value );
		return this;
	}

	/**
	 * Answers value as JSON. Throws from a need or a filter, or once already answered.
	 */
	json( value: T ): void {
		this.#begin( ).json( value );
	}

	/**
	 * Answers 200 {}. Throws from a need or a filter, or once already answered.
	 */
	ok( ): void {
		this.#begin( ).json( {} );
	}

	/**
	 * Answers raw data with its content type. Throws from a need or a filter, or once
	 * already answered.
	 */
	send( this: Ctx<Binary>, data: Buffer | Uint8Array | string, contentType: string ): void {
		this.#begin( ).setHeader( "Content-Type", contentType ).send( data );
	}

	/**
	 * Answers the file (absolute path) as an attachment named name. A missing file
	 * rejects with a 404 HttpError.
	 */
	download( this: Ctx<Binary>, path: string, name: string ): Promise<void> {
		// throws from a need or a filter, or once already answered
		const res = this.#begin( );

		// the file sent by Express: rejects with a 4xx for a missing file, with the
		// error itself for anything else before the start
		return new Promise( ( resolve, reject ) => {
			res.download( path, name, err => {
				// once started, an error is the client leaving: logged as http.aborted (server.ts)
				const failedBeforeStart = err && !res.headersSent;
				if( failedBeforeStart ) {
					// a missing file: 404. Express marks it not to be shown (expose false): the status alone is
					const status = ( err as { status?: unknown } ).status;
					const isClientError = isIntNumber( status ) && status >= 400 && status < 500;
					reject( isClientError ? new HttpError( status ) : err );
				}
				else {
					resolve( );
				}
			} );
		} );
	}

	// ### Internals ############################################################

	/**
	 * Starts the answer with the status set (200 by default) and returns the Express
	 * response. Throws from a need or a filter, or once already answered. A true private
	 * method (#): it returns the response, which must stay out of reach of the application.
	 */
	#begin( ): Response {
		// throws while the need and the filters run: they refuse, the handler answers
		if( !this._answering ) {
			throw new Error( "a filter cannot answer: it refuses by throwing an HttpError, the handler answers" );
		}

		// throws for a second answer
		if( this._sent ) {
			throw new Error( "answer already sent" );
		}

		// the status set, 200 by default
		this._sent = true;
		return this.#res.status( this._status || 200 );
	}

	/**
	 * Runs the steps in order, the handler last: a refusal throws. Answers if the handler
	 * did not.
	 */
	private async _run( steps: readonly Handler[] ) {
		// the need and the filters, which refuse by throwing
		const handler = steps.length - 1;

		for( let i = 0; i < handler; i++ ) {
			await steps[i]( this );
		}

		// then the handler, the only step allowed to answer
		this._answering = true;
		await steps[handler]( this );

		// no answer from the handler: the status set with an empty body (200 without
		// status, then a warning in debug)
		if( !this._sent ) {
			const req = this.#req;
			const isUnexpectedEmpty = !this._status && req.app.get( DEBUG_SETTING );
			if( isUnexpectedEmpty ) {
				const path = req.originalUrl.split( "?" )[0];
				req.log.warn( "http.empty", { method: req.method, path } );
			}

			this.#begin( ).end( );
		}
	}
}
