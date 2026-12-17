/**
 *     _____ __
 *    |__   /  / _
 *      /  /  /_| |_
 *     /  /\____   _|
 *    /_____|   |_|
 *
 * @file build-config.ts
 * @author Etienne Cochard
 *
 * @copyright (c) 2026 R-libre ingenierie
 *
 * Use of this source code is governed by an MIT-style license
 * that can be found in the LICENSE file or at https://opensource.org/licenses/MIT.
 **/

// The build configuration of a project: z4.config.json, in its folder.
//
//   {
//       "entryPoints": ["src/main.ts"],       // default
//       "outdir": "dist",                     // default: ./bin
//       "external": [],
//       "define": {},
//       "copy": [{ "from": "assets", "to": "assets" }],       // to: relative to outdir
//       "dev": { "run": "src/main.ts", "nodeArgs": [], "args": [], "watchDelay": 100 },
//       "esbuild": { "target": "node24" }     // native esbuild options, applied last
//   }
//
// Relative paths are resolved from the folder of the project. $VAR and ${VAR} are
// replaced by the environment variable, which must exist. The package.json of the
// project is read for its "type" (module or not).

import { existsSync, readFileSync } from "node:fs";
import { isAbsolute, join, normalize, parse, resolve, sep } from "node:path";
import type { BuildOptions } from "esbuild";
import { isIntNumber, isPlainObject, isString } from "../src/tools";

// the configuration file read when none is given on the command line
export const DEFAULT_CONFIG_FILE = "z4.config.json";

// values of the keys absent from the file
const DEFAULTS = {
	entryPoints: ["src/main.ts"],
	outdir: "./bin",
	watchDelay: 100,
};

// $NAME or ${NAME}: the name is in the first group (braced) or the second (plain)
const ENV_RE = /\$(?:\{([A-Za-z_][A-Za-z0-9_]*)\}|([A-Za-z_][A-Za-z0-9_]*))/g;

/**
 * A folder or file copied into the output folder.
 */
export interface CopyEntry {
	from: string;	// source, resolved from the folder of the project
	to: string;		// destination, relative to outdir
}

/**
 * The loaded configuration: defaults applied, paths resolved.
 */
export interface BuildConfig {
	root: string;					// folder of the project
	configFile: string;				// path of z4.config.json (it may be absent)
	packageFile: string;			// path of package.json
	package: Record<string, any>;	// content of package.json, empty if absent
	entryPoints: string[];			// files given to esbuild
	outdir: string;					// output folder, emptied by the build
	copy: CopyEntry[];				// files copied after each build
	external: string[];				// modules left out of the bundle
	define: Record<string, string>;	// esbuild define expressions
	dev: {							// settings of the dev command
		// the entry point to run. false: none. absent: the only entry point
		run: string | false;
		args: string[];				// arguments of the program
		nodeArgs: string[];			// arguments of Node, before the program
		watchDelay: number;			// ms to wait for more changes before a rebuild
	};
	esbuild: BuildOptions;			// native esbuild options, applied last
}

/**
 * Replaces $VAR and ${VAR} by the environment variable. Throws if one is not defined.
 */
export function expandEnv( value: string, env = process.env ): string {
	return value.replace( ENV_RE, ( _, braced: string, plain: string ) => {
		// the variable; throws if it is not defined
		const name = braced ?? plain;
		const result = env[name];
		if( result === undefined ) {
			throw new Error( `Environment variable '${name}' is not defined` );
		}

		return result;
	} );
}

/**
 * The path with its variables expanded, resolved from root when relative. Throws if a
 * variable is not defined.
 */
export function resolvePath( root: string, value: string, env = process.env ): string {
	const expanded = expandEnv( value, env );
	return isAbsolute( expanded ) ? normalize( expanded ) : resolve( root, expanded );
}

/**
 * The path of the configuration file, resolved from root.
 */
export function resolveConfigFile( root: string, configFile = DEFAULT_CONFIG_FILE, env = process.env ): string {
	return resolvePath( root, configFile, env );
}

/**
 * The parsed content of a JSON file. Throws, with the label in the message, if it
 * cannot be read or parsed.
 */
function readJson( filename: string, label: string ): any {
	try {
		return JSON.parse( readFileSync( filename, "utf8" ) );
	}
	catch( error ) {
		const reason = error instanceof Error ? error.message : error;
		throw new Error( `Cannot read ${label} '${filename}': ${reason}` );
	}
}

/**
 * Throws if the value is not an array of strings.
 */
function validateStringArray( value: unknown, field: string ) {
	const isStringArray = Array.isArray( value ) && value.every( isString );
	if( !isStringArray ) {
		throw new Error( `${field} must be an array of strings` );
	}
}

/**
 * Throws if the copy list is not an array of { from, to } strings, or if a destination
 * leaves the output folder.
 */
function validateCopy( copy: unknown ) {
	if( !Array.isArray( copy ) ) {
		throw new Error( "copy must be an array" );
	}

	for( const item of copy ) {
		// throws on an entry without string from and to
		const isEntry = !!item && typeof item === "object" && isString( item.from ) && isString( item.to );
		if( !isEntry ) {
			throw new Error( "Each copy entry must contain string 'from' and 'to' fields" );
		}

		// throws on a destination that is absolute or goes above the output folder
		if( isAbsolute( item.to ) ) {
			throw new Error( `copy destination must be relative to outdir: '${item.to}'` );
		}

		const normalized = normalize( item.to );
		const escapes = normalized === ".." || normalized.startsWith( `..${sep}` );
		if( escapes ) {
			throw new Error( `copy destination escapes outdir: '${item.to}'` );
		}
	}
}

/**
 * Reads and checks the build configuration of the project in root. explicit: the file
 * was asked for on the command line, so it must exist; the default file may be absent,
 * the defaults then apply. Throws on the first problem found.
 */
export function loadConfig( root = process.cwd( ), configFile = DEFAULT_CONFIG_FILE, env = process.env, { explicit = false } = {} ): BuildConfig {
	root = resolve( root );

	// package.json, if any; throws if it cannot be read
	const packageFile = join( root, "package.json" );
	const pkg = existsSync( packageFile ) ? readJson( packageFile, "package.json" ) : {};

	// the configuration file; throws if it cannot be read, if an explicit one is
	// missing, or if it is not an object
	const filename = resolveConfigFile( root, configFile, env );
	let cfg: any = {};
	if( existsSync( filename ) ) {
		cfg = readJson( filename, "config" );
	}
	else if( explicit ) {
		throw new Error( `Config file not found: ${filename}` );
	}

	if( !isPlainObject( cfg ) ) {
		throw new Error( "config must be an object" );
	}

	// the entry points; throws unless a non-empty list of strings
	const entryPoints = cfg.entryPoints ?? DEFAULTS.entryPoints;
	const isEntryList = Array.isArray( entryPoints ) && entryPoints.length > 0 && entryPoints.every( isString );
	if( !isEntryList ) {
		throw new Error( "entryPoints must be a non-empty array of strings" );
	}

	// the copy list; throws if invalid
	const copy: CopyEntry[] = cfg.copy ?? [];
	validateCopy( copy );

	// the external modules, under their current or legacy key; throws if both are given
	// or the list is not made of strings
	const hasBothKeys = cfg.external !== undefined && cfg.externals !== undefined;
	if( hasBothKeys ) {
		throw new Error( "Use either 'external' or legacy 'externals', not both" );
	}

	const external: string[] = cfg.external ?? cfg.externals ?? [];
	validateStringArray( external, "external" );

	// the define expressions; throws unless an object of strings
	const define = cfg.define ?? {};
	if( !isPlainObject( define ) ) {
		throw new Error( "define must be an object" );
	}

	if( !Object.values( define ).every( isString ) ) {
		throw new Error( "define values must be strings containing esbuild define expressions" );
	}

	// the output folder; throws unless a string, or if it is the project or a
	// filesystem root (the build empties it)
	const outdirRaw = cfg.outdir ?? DEFAULTS.outdir;
	if( !isString( outdirRaw ) ) {
		throw new Error( "outdir must be a string" );
	}

	const outdir = resolvePath( root, outdirRaw, env );
	if( outdir === root ) {
		throw new Error( "outdir cannot be the project root" );
	}

	if( outdir === parse( outdir ).root ) {
		throw new Error( "outdir cannot be a filesystem root" );
	}

	// the dev section; throws unless an object
	const devCfg = cfg.dev ?? {};
	if( !isPlainObject( devCfg ) ) {
		throw new Error( "dev must be an object" );
	}

	// the entry point to run; throws unless absent, false or a string
	const run = devCfg.run;
	const isRunValid = run === undefined || run === false || isString( run );
	if( !isRunValid ) {
		throw new Error( "dev.run must be a string or false" );
	}

	// the arguments; throws unless lists of strings
	const args: string[] = devCfg.args ?? [];
	validateStringArray( args, "dev.args" );

	const nodeArgs: string[] = devCfg.nodeArgs ?? [];
	validateStringArray( nodeArgs, "dev.nodeArgs" );

	// the delay before a rebuild; throws unless an integer from 0 to 5000
	const watchDelay = devCfg.watchDelay ?? DEFAULTS.watchDelay;
	const isDelayValid = isIntNumber( watchDelay ) && watchDelay >= 0 && watchDelay <= 5000;
	if( !isDelayValid ) {
		throw new Error( "dev.watchDelay must be an integer between 0 and 5000" );
	}

	// the native esbuild options; throws unless absent or an object
	const isEsbuildInvalid = cfg.esbuild !== undefined && !isPlainObject( cfg.esbuild );
	if( isEsbuildInvalid ) {
		throw new Error( "esbuild must be an object" );
	}

	// the configuration, paths resolved and lists copied
	const runPath = isString( run ) ? resolvePath( root, run, env ) : run;

	return {
		root,
		configFile: filename,
		packageFile,
		package: pkg,
		entryPoints: entryPoints.map( entry => resolvePath( root, entry, env ) ),
		outdir,
		copy: copy.map( item => ( { from: resolvePath( root, item.from, env ), to: normalize( item.to ) } ) ),
		external: [...external],
		define: { ...define },
		dev: {
			run: runPath,
			args: [...args],
			nodeArgs: [...nodeArgs],
			watchDelay,
		},
		esbuild: { ...cfg.esbuild },
	};
}
