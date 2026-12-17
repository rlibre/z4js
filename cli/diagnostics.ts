/**
 *     _____ __
 *    |__   /  / _
 *      /  /  /_| |_
 *     /  /\____   _|
 *    /_____|   |_|
 *
 * @file diagnostics.ts
 * @author Etienne Cochard
 *
 * @copyright (c) 2026 R-libre ingenierie
 *
 * Use of this source code is governed by an MIT-style license
 * that can be found in the LICENSE file or at https://opensource.org/licenses/MIT.
 **/

// Errors and warnings of a build, written once on the standard error, formatted by
// esbuild. esbuild itself is kept silent (logLevel), so nothing is printed twice.

import type { BuildFailure, Message, Plugin } from "esbuild";
import { loadEsbuild } from "./esbuild";
import { failure, useColor } from "./print";

/**
 * Formats esbuild messages for the standard error (colored when it is a terminal).
 * Returns one string per message, none for no message.
 */
async function format( messages: Message[], kind: "error" | "warning" ): Promise<string[]> {
	// nothing to format: returns an empty list without loading esbuild
	if( !messages?.length ) {
		return [];
	}

	// formatted by esbuild, to the width of the terminal
	const esbuild = await loadEsbuild( );
	return esbuild.formatMessages( messages, {
		kind,
		color: useColor( process.stderr ),
		terminalWidth: process.stderr.columns || 100,
	} );
}

/**
 * Writes the warnings of a build on the standard error.
 */
export async function printWarnings( messages: Message[] ) {
	for( const line of await format( messages, "warning" ) ) {
		process.stderr.write( line );
	}
}

/**
 * Writes "build failed" then the errors of a build on the standard error, nothing
 * when there is no error.
 */
export async function printErrors( messages: Message[] ) {
	// no error: returns without writing anything
	if( !messages?.length ) {
		return;
	}

	// the failure, then each error
	failure( "build failed" );

	for( const line of await format( messages, "error" ) ) {
		process.stderr.write( line );
	}
}

/**
 * True for an error thrown by esbuild about the sources: it carries its messages.
 */
export function isBuildFailure( error: unknown ): error is BuildFailure {
	return !!( error as BuildFailure )?.errors?.length;
}

/**
 * Writes an error thrown by a build: the messages of esbuild for a build failure, else
 * the message of the error.
 */
export async function printBuildError( error: unknown ) {
	// a build failure: its errors then its warnings, and returns
	if( isBuildFailure( error ) ) {
		await printErrors( error.errors );
		if( error.warnings?.length ) {
			await printWarnings( error.warnings );
		}

		return;
	}

	// any other error: its message only
	const message = error instanceof Error ? error.message : String( error );
	failure( message );
}

/**
 * esbuild plugin that writes the errors, or else the warnings, at the end of each
 * build.
 */
export function diagnosticsPlugin( ): Plugin {
	return {
		name: "z4js-diagnostics",

		/**
		 * Registers the writing of the messages at the end of each build.
		 */
		setup( build ) {
			build.onEnd( async result => {
				// errors: written alone, the warnings are not, and returns
				if( result.errors.length ) {
					await printErrors( result.errors );
					return;
				}

				// no error: the warnings, if any
				if( result.warnings.length ) {
					await printWarnings( result.warnings );
				}
			} );
		},
	};
}
