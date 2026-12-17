/**
 *     _____ __
 *    |__   /  / _
 *      /  /  /_| |_
 *     /  /\____   _|
 *    /_____|   |_|
 *
 * @file http-handlers.ts
 * @author Etienne Cochard
 *
 * @copyright (c) 2026 R-libre ingenierie
 *
 * Use of this source code is governed by an MIT-style license
 * that can be found in the LICENSE file or at https://opensource.org/licenses/MIT.
 **/

// Uniform "not found" and central error handler.
//
// The client receives only a status and a short message: the message of an
// HttpError or of a ShapeError (which names the field, never the value), a fixed
// text otherwise. Details and stack go to the log, never to the response.

import type { ErrorRequestHandler, RequestHandler } from "express";
import { HttpError, statusText } from "./http-error";
import { Logger } from "./logger";
import { LockError } from "./mutex";
import { ShapeError } from "./shared/shape";
import { errorCode, isIntNumber } from "./tools";

/**
 * Answers 404 to a request that no route took.
 */
export const notFoundHandler: RequestHandler = ( _req, res ) => {
	res.status( 404 ).json( { error: "Not Found" } );
};

/**
 * The status of an error raised by Express itself (body too large, invalid JSON...):
 * such an error carries a 4xx status and expose = true, so its status is safe to send.
 * 0 for any other error.
 */
function clientStatus( err: unknown ): number {
	const e = err as { status?: unknown, expose?: unknown };

	// returns 0 for an error that Express does not mark as safe to expose
	const isExposed = e?.expose === true;
	if( !isExposed ) {
		return 0;
	}

	// returns 0 for anything else than a 4xx status
	const status = e.status;
	const isClientError = isIntNumber( status ) && status >= 400 && status < 500;
	return isClientError ? status : 0;
}

/**
 * The central error handler: sends only a status and a short message, logs the rest.
 */
export function createErrorHandler( ): ErrorRequestHandler {
	// four parameters: that is how Express recognizes an error handler
	return ( err, req, res, _next ) => {
		// the logger of the request carries its id (see server.ts)
		const log = req.log ?? Logger.app;

		// the response has started (an error after the answer, a broken download): logged,
		// and an unfinished response is cut, as Express would (it would also write the
		// error on the console). returns without answering
		if( res.headersSent ) {
			log.error( "http.error", { method: req.method, path: req.path, status: res.statusCode, answered: true, err } );
			if( !res.writableEnded ) {
				res.destroy( );
			}

			return;
		}

		// the status and the message sent, by kind of error: 500 and a fixed text by default
		let status = 500;
		let message = "Internal Server Error";
		const fromExpress = clientStatus( err );
		// SQLSTATE 22001: value too long for the column, the client's fault, not a server error
		const isValueTooLong = errorCode( err ) === "22001";

		if( err instanceof HttpError ) {
			status = err.code;
			message = err.message;
		}
		else if( err instanceof LockError ) {
			// a resource held too long, or the shutdown: try again later
			status = 503;
			message = statusText( 503 );
		}
		else if( err instanceof ShapeError ) {
			status = 400;
			message = err.message;
		}
		else if( fromExpress ) {
			status = fromExpress;
			message = statusText( status );
		}
		else if( isValueTooLong ) {
			status = 400;
			message = "value too long";
		}

		// anything else than an error status (an HttpError built with 200...) becomes a 500
		const isErrorStatus = isIntNumber( status ) && status >= 400 && status <= 599;
		if( !isErrorStatus ) {
			status = 500;
			message = "Internal Server Error";
		}

		// logged: an error for a 5xx, a rejection for a 4xx. req.path has no query string
		const data = { method: req.method, path: req.path, status };

		if( status >= 500 ) {
			log.error( "http.error", { ...data, err } );
		}
		else {
			log.info( "http.rejected", data );
		}

		// the answer: the status and the short message only
		res.status( status ).json( { error: message } );
	};
}
