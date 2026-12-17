/**
 *     _____ __
 *    |__   /  / _
 *      /  /  /_| |_
 *     /  /\____   _|
 *    /_____|   |_|
 *
 * @file print.ts
 * @author Etienne Cochard
 *
 * @copyright (c) 2026 R-libre ingenierie
 *
 * Use of this source code is governed by an MIT-style license
 * that can be found in the LICENSE file or at https://opensource.org/licenses/MIT.
 **/

// Console output of the build and dev commands: a colored label, then a value.
// Colors on a terminal only, never with NO_COLOR, forced by FORCE_COLOR (except "0").

import { styleText } from "node:util";

type Style = Parameters<typeof styleText>[0];

/**
 * True when the output to the stream may be colored.
 */
export function useColor( stream: NodeJS.WriteStream = process.stdout ): boolean {
	// NO_COLOR wins, then FORCE_COLOR, then a terminal
	if( process.env.NO_COLOR !== undefined ) {
		return false;
	}

	if( process.env.FORCE_COLOR !== undefined ) {
		return process.env.FORCE_COLOR !== "0";
	}

	return !!stream.isTTY;
}

/**
 * The text in the style when the stream (default: standard output) may be colored,
 * otherwise as is.
 */
function paint( style: Style, text: string, stream?: NodeJS.WriteStream ): string {
	return useColor( stream ) ? styleText( style, text ) : text;
}

/**
 * Writes the colored label in a column of 11 characters, then the value.
 */
function labeled( style: Style, label: string, value: string ) {
	const left = paint( style, label.padEnd( 11 ) );

	// a label alone loses its padding
	const line = value === "" ? left.trimEnd( ) : left + value;
	console.log( line );
}

/**
 * Writes an information line: cyan label, then the value.
 */
export function info( label: string, value = "" ) {
	labeled( "cyan", label, value );
}

/**
 * Writes a success line: green label, then the value.
 */
export function success( label: string, value = "" ) {
	labeled( "green", label, value );
}

/**
 * Writes a warning in yellow on the warning output.
 */
export function warning( message: string ) {
	console.warn( paint( "yellow", message ) );
}

/**
 * Writes a failure in red on the error output.
 */
export function failure( message: string ) {
	console.error( paint( "red", message, process.stderr ) );
}
