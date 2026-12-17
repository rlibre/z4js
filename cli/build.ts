/**
 *     _____ __
 *    |__   /  / _
 *      /  /  /_| |_
 *     /  /\____   _|
 *    /_____|   |_|
 *
 * @file build.ts
 * @author Etienne Cochard
 *
 * @copyright (c) 2026 R-libre ingenierie
 *
 * Use of this source code is governed by an MIT-style license
 * that can be found in the LICENSE file or at https://opensource.org/licenses/MIT.
 **/

// The build command: bundles the project described by z4.config.json.
//
//   z4js build [--config <file>] [--debug]
//
// A production build is minified, without source map. --debug keeps the output
// readable and writes linked source maps. The output folder is emptied first.

import { mkdir, rm } from "node:fs/promises";
import { parseArgs } from "node:util";
import { DEFAULT_CONFIG_FILE, expandEnv, loadConfig } from "./build-config";
import { createBuildOptions } from "./build-options";
import { isBuildFailure, printBuildError } from "./diagnostics";
import { loadEsbuild } from "./esbuild";
import { info, success } from "./print";

/**
 * Runs the build command: argv are the arguments after "build", root the folder of the
 * project. Throws on an invalid argument or configuration; a failed build sets the exit
 * code to 1.
 */
export async function build( argv: string[] = [], root = process.cwd( ) ) {
	// the options; throws on an unknown option or an extra argument
	const { values, positionals } = parseArgs( {
		args: argv,
		options: {
			config: { type: "string" },
			debug: { type: "boolean", default: false },
		},
		allowPositionals: true,
		strict: true,
	} );

	if( positionals.length ) {
		throw new Error( `Unexpected argument: ${positionals[0]}` );
	}

	// the configuration, given or the default one; throws if it is missing or invalid
	const configArg = values.config ? expandEnv( values.config ) : DEFAULT_CONFIG_FILE;
	const isExplicit = values.config !== undefined;
	const config = loadConfig( root, configArg, process.env, { explicit: isExplicit } );
	const mode = values.debug ? "debug" : "production";

	info( "mode", mode );
	info( "config", config.configFile );
	info( "outdir", config.outdir );

	// an empty output folder
	await rm( config.outdir, { recursive: true, force: true } );
	await mkdir( config.outdir, { recursive: true } );

	// the build, timed
	const esbuild = await loadEsbuild( );
	const started = performance.now( );

	try {
		await esbuild.build( createBuildOptions( config, mode ) );
		const elapsedMs = Math.round( performance.now( ) - started );
		success( "built", `${elapsedMs}ms` );
	}
	catch( error ) {
		// the diagnostics of esbuild are already written by diagnosticsPlugin: only
		// the other failures are written here
		if( !isBuildFailure( error ) ) {
			await printBuildError( error );
		}

		process.exitCode = 1;
	}
}
