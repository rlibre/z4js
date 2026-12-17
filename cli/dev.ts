/**
 *     _____ __
 *    |__   /  / _
 *      /  /  /_| |_
 *     /  /\____   _|
 *    /_____|   |_|
 *
 * @file dev.ts
 * @author Etienne Cochard
 *
 * @copyright (c) 2026 R-libre ingenierie
 *
 * Use of this source code is governed by an MIT-style license
 * that can be found in the LICENSE file or at https://opensource.org/licenses/MIT.
 **/

// The dev command: watches the sources, rebuilds, and runs Node after each successful
// build.
//
//   z4js dev [--config <file>] [--no-restart|--no-run]
//
// --no-restart launches Node once and keeps building without restarting it. --no-run
// only builds. The configuration file is watched too: a change reloads it.

import { watch } from "node:fs";
import type { FSWatcher } from "node:fs";
import { basename, dirname } from "node:path";
import { parseArgs } from "node:util";
import type { BuildContext } from "esbuild";
import { DEFAULT_CONFIG_FILE, expandEnv, loadConfig, resolveConfigFile } from "./build-config";
import type { BuildConfig } from "./build-config";
import { createBuildOptions } from "./build-options";
import { devPlugin } from "./dev-plugin";
import { loadEsbuild } from "./esbuild";
import { failure, info, success } from "./print";
import { NodeRunner } from "./runner";

/**
 * Runs the dev command: argv are the arguments after "dev", root the folder of the
 * project. Watches until SIGINT or SIGTERM, which exit the process. Throws on an invalid
 * argument, or if the first configuration is missing or invalid. Returns the function
 * that stops the watch.
 */
export async function dev( argv: string[] = [], root = process.cwd( ) ) {
	// the options; throws on an unknown option, an extra argument, or both --no-run and
	// --no-restart
	const { values, positionals } = parseArgs( {
		args: argv,
		options: {
			config: { type: "string" },
			"no-run": { type: "boolean", default: false },
			"no-restart": { type: "boolean", default: false },
		},
		allowPositionals: true,
		strict: true,
	} );

	if( positionals.length ) {
		throw new Error( `Unexpected argument: ${positionals[0]}` );
	}

	const isBothDisabled = values["no-run"] && values["no-restart"];
	if( isBothDisabled ) {
		throw new Error( "--no-restart has no effect with --no-run" );
	}

	// the configuration file, given or the default one; throws if a variable of its
	// path is not defined
	const configArg = values.config ? expandEnv( values.config ) : DEFAULT_CONFIG_FILE;
	const explicit = values.config !== undefined;
	const watchedConfigFile = resolveConfigFile( root, configArg );

	// the state of the command, shared by the functions below
	const esbuild = await loadEsbuild( );
	const runner = new NodeRunner( );

	let context: BuildContext;								// the running esbuild context
	let configWatcher: FSWatcher;							// watches the folder of the configuration file
	let stopping = false;									// stop( ) was called
	let reloadTimer: NodeJS.Timeout;						// delays a reload while the file changes
	let reloadChain: Promise<void> = Promise.resolve( );	// the reloads, one after the other

	/**
	 * A new esbuild context for the configuration, already watching. Throws if it cannot
	 * be created or cannot watch (it is then disposed).
	 */
	async function createContext( config: BuildConfig ): Promise<BuildContext> {
		// the context, with the plugin that runs the output
		const pluginOptions = { run: !values["no-run"], restart: !values["no-restart"] };
		const plugin = devPlugin( config, runner, pluginOptions );
		const next = await esbuild.context( createBuildOptions( config, "dev", [plugin] ) );

		// the watch; on failure the context is disposed, then the error thrown again
		try {
			await next.watch( { delay: config.dev.watchDelay } );
			return next;
		}
		catch( error ) {
			await next.dispose( );
			throw error;
		}
	}

	/**
	 * Starts the first watch, then says what is watched. Throws if the context cannot be
	 * created.
	 */
	async function start( config: BuildConfig ) {
		// the context, watching
		context = await createContext( config );

		// the settings, then the disabled steps
		info( "mode", "dev" );
		info( "config", config.configFile );
		info( "outdir", config.outdir );

		if( values["no-run"] ) {
			info( "run", "disabled" );
		}
		else if( values["no-restart"] ) {
			info( "restart", "disabled" );
		}

		// the number of entry points watched
		const count = config.entryPoints.length;
		const noun = count === 1 ? "entry" : "entries";
		success( "watching", `${count} ${noun}` );
	}

	/**
	 * The configuration changed: a new context replaces the running one, which is kept
	 * if the new configuration is wrong.
	 */
	async function reload( ) {
		// the new context; returns with a message, keeping the running one, if the
		// configuration is wrong or the context cannot be created
		let next: BuildContext;

		try {
			next = await createContext( loadConfig( root, configArg, process.env, { explicit } ) );
		}
		catch( error ) {
			const reason = error instanceof Error ? error.message : error;
			failure( `config: ${reason}` );
			return;
		}

		// the running context is replaced, then disposed
		const previous = context;
		context = next;
		await previous?.dispose( );

		success( "config", "reloaded" );
	}

	/**
	 * Reloads 150 ms after the last change of the file, after the reloads already
	 * running.
	 */
	function scheduleReload( ) {
		clearTimeout( reloadTimer );
		reloadTimer = setTimeout( ( ) => {
			reloadChain = reloadChain.then( reload, reload );
		}, 150 );
	}

	// the first watch; throws if the configuration is missing or invalid
	await start( loadConfig( root, configArg, process.env, { explicit } ) );

	// the folder of the configuration file is watched, not the file: an editor may
	// replace the file. a null name means the system did not say which file changed
	const watchName = basename( watchedConfigFile );
	configWatcher = watch( dirname( watchedConfigFile ), { persistent: true }, ( _event, filename ) => {
		const isConfigFile = filename === null || filename.toString( ) === watchName;
		if( isConfigFile ) {
			scheduleReload( );
		}
	} );

	/**
	 * Stops everything once: the configuration watch, the reloads, the build watch, then
	 * the process being run.
	 */
	async function stop( ) {
		// returns at once on a second call
		if( stopping ) {
			return;
		}

		// no more reload, then the running one ends (its error does not matter)
		stopping = true;
		clearTimeout( reloadTimer );
		configWatcher?.close( );
		await reloadChain.catch( ( ) => { } );

		// the build watch, then the process
		await context?.dispose( );
		await runner.stop( );
	}

	// SIGINT and SIGTERM stop everything, then exit the process with code 0
	for( const signal of ["SIGINT", "SIGTERM"] as const ) {
		process.once( signal, async ( ) => {
			await stop( );
			process.exit( 0 );
		} );
	}

	return { stop };
}
