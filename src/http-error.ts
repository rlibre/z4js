/**
 *     _____ __
 *    |__   /  / _
 *      /  /  /_| |_
 *     /  /\____   _|
 *    /_____|   |_|
 *
 * @file http-error.ts
 * @author Etienne Cochard
 *
 * @copyright (c) 2026 R-libre ingenierie
 *
 * Use of this source code is governed by an MIT-style license
 * that can be found in the LICENSE file or at https://opensource.org/licenses/MIT.
 **/

// HTTP error carrying a status code. The central error handler sends only the
// status and the message; the cause (if any) is logged but never sent.

// the standard text of each status
const STATUS_TEXT: Record<number, string> = {
	200: "OK",
	201: "Created",
	202: "Accepted",
	203: "Non-Authoritative Information",
	204: "No Content",
	205: "Reset Content",
	206: "Partial Content",

	300: "Multiple Choices",
	301: "Moved Permanently",
	302: "Found",
	303: "See Other",
	304: "Not Modified",
	307: "Temporary Redirect",
	308: "Permanent Redirect",

	400: "Bad Request",
	401: "Unauthorized",
	402: "Payment Required",
	403: "Forbidden",
	404: "Not Found",
	405: "Method Not Allowed",
	406: "Not Acceptable",
	407: "Proxy Authentication Required",
	408: "Request Timeout",
	409: "Conflict",
	410: "Gone",
	411: "Length Required",
	412: "Precondition Failed",
	413: "Request Too Large",
	414: "Request-URI Too Long",
	415: "Unsupported Media Type",
	416: "Range Not Satisfiable",
	417: "Expectation Failed",
	429: "Too Many Requests",

	// custom code
	499: "Application error",

	500: "Internal Server Error",
	501: "Not Implemented",
	502: "Bad Gateway",
	503: "Service Unavailable",
	504: "Gateway Timeout",
	505: "HTTP Version Not Supported",
	511: "Network Authentication Required"
};

/**
 * Standard text of a status ("Not Found"), "Error" if unknown.
 */
export function statusText( code: number ): string {
	return STATUS_TEXT[code] ?? "Error";
}

/**
 * An error that answers the request with its status and a short message.
 */
export class HttpError extends Error {
	readonly code: number;	// HTTP status sent to the client

	/**
	 * message defaults to the standard text of the status. cause is the original error:
	 * logged by the error handler, never sent to the client.
	 */
	constructor( code: number, message?: string, options?: { cause?: unknown } ) {
		super( message ?? statusText( code ), options );
		this.name = "HttpError";
		this.code = code;
	}
}
