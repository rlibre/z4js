/**
 *     _____ __
 *    |__   /  / _
 *      /  /  /_| |_
 *     /  /\____   _|
 *    /_____|   |_|
 *
 * @file runner.ts
 * @author Etienne Cochard
 *
 * @copyright (c) 2026 R-libre ingenierie
 *
 * Use of this source code is governed by an MIT-style license
 * that can be found in the LICENSE file or at https://opensource.org/licenses/MIT.
 **/

// The Node process of the dev command: the built entry point, run again after each
// successful build.

import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { normalize, resolve } from "node:path";
import type { Metafile } from "esbuild";
import type { BuildConfig } from "./build-config";
import { info, success, warning } from "./print";

/**
 * True when both paths name the same file (case ignored on Windows).
 */
function samePath( a: string, b: string ): boolean {
	const left = normalize( resolve( a ) );
	const right = normalize( resolve( b ) );

	const isWindows = process.platform === "win32";
	return isWindows ? left.toLowerCase( ) === right.toLowerCase( ) : left === right;
}

/**
 * The output file of the entry point to run: dev.run (one of the entry points), or the
 * only entry point. null when dev.run is false. Throws if dev.run is not an entry point,
 * is missing with several entry points, or if no JavaScript output comes from it.
 */
export function findRunnableOutput( config: BuildConfig, metafile: Metafile ): string {
	// returns null when nothing must run
	if( config.dev.run === false ) {
		return null;
	}

	// the entry point: dev.run, which must be one of the entry points; throws otherwise
	let entryPoint: string;

	if( config.dev.run ) {
		entryPoint = config.dev.run;

		const isEntryPoint = config.entryPoints.some( entry => samePath( entry, entryPoint ) );
		if( !isEntryPoint ) {
			throw new Error( `dev.run must reference one of entryPoints: '${config.dev.run}'` );
		}
	}
	else {
		// or the only entry point; throws if there are several
		if( config.entryPoints.length !== 1 ) {
			throw new Error( "dev.run is required when multiple entryPoints are configured" );
		}

		entryPoint = config.entryPoints[0];
	}

	// the JavaScript output built from that entry point
	for( const [output, meta] of Object.entries( metafile?.outputs ?? {} ) ) {
		if( !meta.entryPoint ) {
			continue;
		}

		const source = resolve( config.root, meta.entryPoint );
		if( !samePath( source, entryPoint ) ) {
			continue;
		}

		const target = resolve( config.root, output );
		const isScript = /\.(?:mjs|cjs|js)$/i.test( target );
		if( isScript ) {
			return target;
		}
	}

	// throws when none was found
	throw new Error( `Cannot determine output file for '${entryPoint}'` );
}

/**
 * True when there is no process, or it has ended.
 */
function exited( child: ChildProcess ): boolean {
	return !child || child.exitCode !== null || child.signalCode !== null;
}

/**
 * Waits for the end of the process: true if it ended within the timeout (ms).
 */
function waitForExit( child: ChildProcess, timeout = 1500 ): Promise<boolean> {
	// already ended
	if( exited( child ) ) {
		return Promise.resolve( true );
	}

	// the exit, or false at the end of the timeout
	return new Promise( resolve => {
		const timer = setTimeout( ( ) => resolve( false ), timeout );

		child.once( "exit", ( ) => {
			clearTimeout( timer );
			resolve( true );
		} );
	} );
}

/**
 * Runs the built entry point with Node, one process at a time.
 */
export class NodeRunner {
	private _child: ChildProcess = null;	// the process being run, null if none
	private _running: string = null;		// the file it runs, null if none

	/**
	 * The file being run, null if none.
	 */
	get target( ): string {
		return this._running;
	}

	/**
	 * Stops the process: SIGTERM, then SIGKILL if it is still there after 1.5 s.
	 */
	async stop( ) {
		// forgotten at once: its exit is no more reported
		const child = this._child;
		this._forget( );

		// returns when there is nothing to stop, or it cannot be signaled
		if( exited( child ) ) {
			return;
		}

		try {
			child.kill( );
		}
		catch {
			return;
		}

		// killed when it does not end in time
		const hasExited = await waitForExit( child );
		if( !hasExited ) {
			try {
				child.kill( "SIGKILL" );
			}
			catch {
				// already gone
			}

			await waitForExit( child, 500 );
		}
	}

	/**
	 * Stops the running process, then runs target with the Node and program arguments
	 * of the configuration. Throws if the file does not exist.
	 */
	async restart( target: string, config: BuildConfig ) {
		// returns when there is nothing to run; throws on a missing file
		if( !target ) {
			return;
		}

		if( !existsSync( target ) ) {
			throw new Error( `Cannot run missing output: ${target}` );
		}

		// the previous process ends first
		await this.stop( );

		// the new one, on the console of the command
		const args = [...config.dev.nodeArgs, target, ...config.dev.args];
		info( "run", `${process.execPath} ${args.join( " " )}` );

		const child = spawn( process.execPath, args, { cwd: config.root, env: process.env, stdio: "inherit" } );
		this._child = child;
		this._running = target;

		// a launch error is reported; the process is forgotten unless already replaced
		child.once( "error", error => {
			if( this._child === child ) {
				this._forget( );
			}

			warning( `process: ${error.message}` );
		} );

		// its end is reported, unless it was replaced or stopped meanwhile
		child.once( "exit", ( code, signal ) => {
			if( this._child !== child ) {
				return;
			}

			this._forget( );

			if( signal ) {
				success( "process", `stopped (${signal})` );
			}
			else if( code ) {
				warning( `process exited with code ${code}` );
			}
		} );
	}

	/**
	 * Forgets the process: none is running anymore for the runner.
	 */
	private _forget( ) {
		this._child = null;
		this._running = null;
	}
}
