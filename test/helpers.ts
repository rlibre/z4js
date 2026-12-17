// Shared by the tests: a temporary folder, the real server on a free port, and requests.

import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after } from "node:test";
import { Config, Logger, SecurityLog, serve } from "../src/index";
import type { RouteGroup } from "../src/index";

/**
 * A new empty folder, deleted when the test process exits: after( ) hooks run in their
 * order of registration, a folder removed there may still hold an open database (Windows).
 */
export function tempDir( ): string {
	const dir = mkdtempSync( join( tmpdir( ), "z4js-test-" ) );
	process.once( "exit", ( ) => rmSync( dir, { recursive: true, force: true } ) );
	return dir;
}

/**
 * A free port of the loopback: the one the system gives to a probe server, closed
 * before it resolves.
 */
function freePort( ): Promise<number> {
	return new Promise( ( resolve, reject ) => {
		const probe = createServer( );
		probe.once( "error", reject );
		probe.listen( 0, "127.0.0.1", ( ) => {
			const { port } = probe.address( ) as { port: number };
			probe.close( ( ) => resolve( port ) );
		} );
	} );
}

/**
 * The logs of the process, created by the first configuration of the test file: quiet
 * logger, security log in a temporary file.
 */
function ensureLogs( ) {
	// Logger.app throws while the logger is not created: then both logs are created
	try {
		Logger.app;
	}
	catch {
		Logger.create( { level: "fatal" } );
		SecurityLog.create( { file: join( tempDir( ), "security.log" ) } );
	}
}

/**
 * A server started by startServer.
 */
export interface TestServer {
	/**
	 * Sends a request to the server and gives its answer.
	 */
	call( method: string, path: string, options?: CallOptions ): Promise<Answer>;
}

/**
 * What a call sends besides its method and path.
 */
export interface CallOptions {
	body?: unknown;						// sent as JSON when given
	token?: string;						// sent as Authorization: Bearer
	headers?: Record<string, string>;	// other headers
}

/**
 * The answer of a call.
 */
export interface Answer {
	status: number;		// HTTP status
	body: any;			// the parsed JSON, null if the answer is not JSON
	text: string;		// the raw text of the answer
	headers: Headers;	// headers of the answer
}

/**
 * The configuration of a test server: debug, a free port of the loopback, plus the
 * given keys of the configuration file. Creates the logger of the process (quiet).
 */
export async function testConfig( settings: Record<string, unknown> = {} ): Promise<Config> {
	// the configuration file, in a temporary folder
	const file = join( tempDir( ), "config.json" );
	const port = await freePort( );
	const content = JSON.stringify( { mode: "debug", server: { port }, ...settings } );
	writeFileSync( file, content );

	// the logs, then the configuration loaded as an application would
	ensureLogs( );
	return Config.load( Config, file );
}

/**
 * serve( ) with these groups (testConfig( ) by default), closed at the end of the test
 * file: to call at the top level of the file (await), not in a hook (an after( )
 * registered in a hook runs at the end of that hook).
 */
export async function startServer( groups: RouteGroup[], config?: Config ): Promise<TestServer> {
	// the real server, closed after the tests of the file
	config ??= await testConfig( );
	const running = await serve( { config, groups, handleSignals: false } );
	after( ( ) => running.close( ) );

	const base = `http://127.0.0.1:${config.server.port}`;

	return {
		/**
		 * Sends the request with its JSON body and token, and reads the answer.
		 */
		async call( method, path, options = {} ) {
			// the headers: the given ones, plus the content type of a body and the token
			const headers: Record<string, string> = { ...options.headers };
			const hasBody = options.body !== undefined;
			if( hasBody ) {
				headers["content-type"] = "application/json";
			}

			if( options.token ) {
				headers.authorization = `Bearer ${options.token}`;
			}

			// the request
			const body = hasBody ? JSON.stringify( options.body ) : undefined;
			const r = await fetch( base + path, { method, headers, body } );

			// the answer: its text, and its JSON when it is JSON
			const text = await r.text( );
			let json: unknown = null;
			try {
				json = JSON.parse( text );
			}
			catch {
				// not JSON: text only
			}

			return { status: r.status, body: json, text, headers: r.headers };
		},
	};
}
