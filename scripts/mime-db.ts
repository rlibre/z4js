// Regenerates src/mime-db.json: the npm package mime-db, reduced to what mime-types
// reads. Run it after each update of express (and so of mime-types / mime-db):
//
//   npm run mime-db
//
// WHY
// Express loads mime-types (express.static, res.type, req.is...), which loads the whole
// mime-db: 2522 types, 157 KB of JSON (228 KB in a debug bundle). mime-types only reads
//   - the types that have extensions or a charset (1042 of them)
//   - their fields extensions and charset, and source for the types that share an
//     extension with another one (mime-score uses it to choose between them)
// compressible, the other types and the other fields are never read. Reduced: 54 KB.
// Checked with mime-db 1.54.0 and mime-types 3.0.2.
//
// HOW
// The application bundler maps the package to the reduced file (z4.config.json):
//
//   "esbuild": { "alias": { "mime-db": "@r-libre/z4js/mime-db" } }
//
// LOSSLESS, CHECKED HERE
// mime-types is loaded once on each database, and lookup, contentType, extension and
// charset are compared over every extension and every type: the script fails (and
// writes nothing) at the first difference. If mime-types starts reading another field,
// this check fails: then keep that field below.
//
// RISK
// A file not regenerated after an update of mime-db misses the newest types: a static
// file of such a type is served as application/octet-stream, never with a wrong type.
//
// TO REMOVE IT
// 1. in the z4.config.json of each application, delete the "mime-db" alias
// 2. in the package.json of z4js, delete the export "./mime-db" and the script "mime-db"
// 3. delete src/mime-db.json and this file, and their mentions in aicontext.md,
//    README.md and CLAUDE.md

import { writeFileSync } from "node:fs";
import { createRequire } from "node:module";

const require = createRequire( import.meta.url );
const OUT = new URL( "../src/mime-db.json", import.meta.url );

/**
 * One type of mime-db.
 */
interface MimeEntry {
	source?: string;		// who defines the type (iana, apache, nginx)
	charset?: string;		// default charset of the type
	extensions?: string[];	// file extensions of the type
	compressible?: boolean;	// never read by mime-types: dropped
}

type MimeDb = Record<string, MimeEntry>;

/**
 * mime-types loaded on the given database: its module cache entry is swapped for the
 * time of the load, then put back.
 */
function mimeTypesOn( db: MimeDb ) {
	// the cache entry of mime-db replaced by the given database, mime-types forgotten
	const dbId = require.resolve( "mime-db" );
	const typesId = require.resolve( "mime-types" );
	const saved = require.cache[dbId];

	require.cache[dbId] = { id: dbId, filename: dbId, loaded: true, exports: db } as NodeJS.Module;
	delete require.cache[typesId];

	// mime-types loaded again, on that database
	const types = require( "mime-types" );

	// the cache put back as it was
	delete require.cache[typesId];
	require.cache[dbId] = saved;
	return types;
}

// ### Reduction ################################################################

const full: MimeDb = require( "mime-db" );

// the types that share an extension with another one: the only ones that need source
const owners = new Map<string, string[]>( );

for( const [type, entry] of Object.entries( full ) ) {
	for( const ext of entry.extensions ?? [] ) {
		const known = owners.get( ext ) ?? [];
		owners.set( ext, [...known, type] );
	}
}

const shared = [...owners.values( )].filter( list => list.length > 1 );
const contested = new Set( shared.flat( ) );

// the types that mime-types reads, with their fields that it reads, in the same order
const reduced: MimeDb = {};

for( const [type, entry] of Object.entries( full ) ) {
	const isRead = !!entry.extensions || !!entry.charset;
	if( !isRead ) {
		continue;
	}

	const kept: MimeEntry = {};
	const needsSource = !!entry.source && contested.has( type );
	if( needsSource ) {
		kept.source = entry.source;
	}

	if( entry.charset ) {
		kept.charset = entry.charset;
	}

	if( entry.extensions ) {
		kept.extensions = entry.extensions;
	}

	reduced[type] = kept;
}

// ### Check ####################################################################

const a = mimeTypesOn( full );
const b = mimeTypesOn( reduced );
const differences: string[] = [];

// every extension, by lookup and contentType
for( const ext of owners.keys( ) ) {
	for( const fn of ["lookup", "contentType"] ) {
		const expected = a[fn]( ext );
		const actual = b[fn]( ext );
		if( expected !== actual ) {
			differences.push( `${fn}( "${ext}" )` );
		}
	}
}

// every type, plus unknown ones and a content type with a charset, by extension,
// charset and contentType
const checkedTypes = [...Object.keys( full ), "text/x-unknown", "application/x-unknown", "text/html; charset=latin1"];

for( const type of checkedTypes ) {
	for( const fn of ["extension", "charset", "contentType"] ) {
		const expected = a[fn]( type );
		const actual = b[fn]( type );
		if( expected !== actual ) {
			differences.push( `${fn}( "${type}" )` );
		}
	}
}

// exits without writing anything at the first difference (the first 20 listed)
if( differences.length ) {
	const listed = differences.slice( 0, 20 ).join( "\n" );
	console.error( `mime-db: the reduced database differs, nothing written:\n${listed}` );
	process.exit( 1 );
}

// ### Writing ##################################################################

// one type per line: readable diffs when mime-db changes
const lines = Object.entries( reduced ).map( ( [type, entry] ) => `${JSON.stringify( type )}:${JSON.stringify( entry )}` );
writeFileSync( OUT, `{\n${lines.join( ",\n" )}\n}\n` );

// what was done: version, types and sizes before and after
const version = require( "mime-db/package.json" ).version;
const fullTypes = Object.keys( full ).length;
const fullKb = ( JSON.stringify( full ).length / 1024 ).toFixed( 0 );
const reducedKb = ( JSON.stringify( reduced ).length / 1024 ).toFixed( 0 );
console.log( `src/mime-db.json: mime-db ${version}, ${fullTypes} -> ${lines.length} types, ` +
	`${fullKb} -> ${reducedKb} KB, lossless` );
