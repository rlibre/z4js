/**
 *     _____ __
 *    |__   /  / _
 *      /  /  /_| |_
 *     /  /\____   _|
 *    /_____|   |_|
 *
 * @file dev-plugin.ts
 * @author Etienne Cochard
 *
 * @copyright (c) 2026 R-libre ingenierie
 *
 * Use of this source code is governed by an MIT-style license
 * that can be found in the LICENSE file or at https://opensource.org/licenses/MIT.
 **/

// The esbuild plugin of the dev command: after each successful build, says how long it
// took and runs the output again.

import type { Plugin } from "esbuild";
import type { BuildConfig } from "./build-config";
import { failure, success } from "./print";
import { findRunnableOutput } from "./runner";
import type { NodeRunner } from "./runner";

/**
 * What the plugin does after a successful build.
 */
export interface DevPluginOptions {
	run?: boolean;		// false: never run the output (--no-run)
	// false: run it once, do not restart it after the next builds (--no-restart)
	restart?: boolean;
}

/**
 * The esbuild plugin of the dev command: times each build and, after a successful one,
 * runs the output again with the runner.
 */
export function devPlugin( config: BuildConfig, runner: NodeRunner, { run = true, restart = true }: DevPluginOptions = {} ): Plugin {
	let started = 0;	// performance.now( ) at the start of the current build, ms

	return {
		name: "z4js-dev",

		/**
		 * Registers the timer at the start of each build, the run at its end.
		 */
		setup( build ) {
			// the start of each build, for its duration
			build.onStart( ( ) => {
				started = performance.now( );
			} );

			// the end of each build
			build.onEnd( async result => {
				// returns on a failed build: the diagnostics plugin writes the errors
				if( result.errors.length ) {
					return;
				}

				// the duration of the build
				const elapsedMs = Math.round( performance.now( ) - started );
				success( "built", `${elapsedMs}ms` );

				// returns when the output is never run, or already runs without restart
				const isRunWanted = run && ( restart || !runner.target );
				if( !isRunWanted ) {
					return;
				}

				// the output, run again; a failure is written, the watch goes on
				try {
					const target = findRunnableOutput( config, result.metafile );
					await runner.restart( target, config );
				}
				catch( error ) {
					const message = error instanceof Error ? error.message : String( error );
					failure( message );
				}
			} );
		},
	};
}
