#!/usr/bin/env node
/**
 *     _____ __
 *    |__   /  / _
 *      /  /  /_| |_
 *     /  /\____   _|
 *    /_____|   |_|
 *
 * @file z4js.ts
 * @author Etienne Cochard
 *
 * @copyright (c) 2026 R-libre ingenierie
 *
 * Use of this source code is governed by an MIT-style license
 * that can be found in the LICENSE file or at https://opensource.org/licenses/MIT.
 **/

// The z4js command line: development tools, run from the folder of a project.
//
//   z4js build [--config <file>] [--debug]
//   z4js dev [--config <file>] [--no-restart|--no-run]
//   z4js apidoc [--project=tsconfig.json] [--out=api.json]
//   npm start | z4js log [--level=warn]

import { writeFileSync } from "node:fs";
import { argValue } from "../src/tools";
import { apidoc } from "./apidoc";
import { build } from "./build";
import { dev } from "./dev";
import { log } from "./log";

// written on an unknown or missing command
const USAGE = `usage: z4js <command> [options]

commands:
  build    bundles the project described by z4.config.json (production build)
           --config <file>             another configuration file
           --debug                     readable output, linked source maps
  dev      watches the sources, rebuilds, and runs Node after each successful build
           --config <file>             another configuration file
           --no-restart                launches Node once, keeps building
           --no-run                    builds only
  apidoc   OpenAPI 3 description of the routes, read from the sources
           --project=<tsconfig.json>   project to read (default: tsconfig.json)
           --out=<file>                output file (default: standard output)
  log      colors the log lines read on the standard input (npm start | z4js log)
           --level=<level>             hides the lines below it (debug, info, warn, error, fatal)`;

const command = process.argv[2];

// runs the command; an error of any command is written on one line and sets the exit
// code to 1, as does an unknown command (after the usage)
try {
	switch( command ) {
		case "build": {
			await build( process.argv.slice( 3 ) );
			break;
		}
		case "dev": {
			await dev( process.argv.slice( 3 ) );
			break;
		}
		case "apidoc": {
			// the description and its warnings, the warnings on the error output
			const project = argValue( "project" ) ?? "tsconfig.json";
			const { doc, warnings } = await apidoc( project );

			for( const warning of warnings ) {
				console.error( "warning: " + warning );
			}

			// the JSON in the file given by --out, otherwise on the standard output
			const json = JSON.stringify( doc, null, "\t" ) + "\n";
			const out = argValue( "out" );
			if( out ) {
				writeFileSync( out, json );
			}
			else {
				process.stdout.write( json );
			}

			break;
		}
		case "log": {
			await log( argValue( "level" ) );
			break;
		}
		default: {
			console.error( USAGE );
			process.exitCode = 1;
			break;
		}
	}
}
catch( e ) {
	const message = e instanceof Error ? e.message : e;
	console.error( "z4js: " + message );
	process.exitCode = 1;
}
