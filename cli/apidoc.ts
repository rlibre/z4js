/**
 *     _____ __
 *    |__   /  / _
 *      /  /  /_| |_
 *     /  /\____   _|
 *    /_____|   |_|
 *
 * @file apidoc.ts
 * @author Etienne Cochard
 *
 * @copyright (c) 2026 R-libre ingenierie
 *
 * Use of this source code is governed by an MIT-style license
 * that can be found in the LICENSE file or at https://opensource.org/licenses/MIT.
 **/

// The apidoc command: writes the OpenAPI 3 description of the routes of a project.
//
// Nothing runs: the TypeScript compiler reads the sources and finds
//   - the groups and what they mount: RouteGroup.guarded/unprotected( ... ).add( ... )
//   - the routes of each EndPoints: this.get/post/put/patch/del( path, handler, options )
//     and this.route( path, ... ) for the endpoints of a Channel
//   - the values read by each handler on its Ctx: ctx.paramValue, ctx.bodyValue,
//     ctx.queryValue, with their type and options, the files of ctx.filesOf (then the
//     body is multipart), and the statuses it answers (ctx.status( 201 ), new
//     HttpError( 404 ))
//   - the comment above the handler, as the description of the route
//
// Names, types and options must be literals (or constants): anything else is reported
// as a warning, never guessed. Methods of the EndPoints called by a handler
// (this.need( ... )) are read too.

import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type * as TS from "typescript";
import { statusText } from "../src/http-error";
import type { Method } from "../src/endpoints";
import type { ArgType, ValueType } from "../src/params";
import { joinPath, PARAM_RE } from "../src/paths";

// a JSON object: the document and its parts
type Json = Record<string, any>;

// OpenAPI schema of each single kind of value read by paramValue, bodyValue and queryValue
const SCALARS = {
	"string": { type: "string" },
	"number": { type: "number" },
	"integer": { type: "integer" },
	"boolean": { type: "boolean" },
	"object": { type: "object" },
	"any": {},
	"uuid": { type: "string", format: "uuid" },
	"enum": { type: "string" },
	"date": { type: "string", format: "date-time", description: "or a timestamp in milliseconds" },
	"sql-date": { type: "string", format: "date" },
	"sql-datetime": { type: "string", example: "2026-01-31 12:00:00" },
	"time": { type: "string", example: "12:00:00" },
} satisfies Record<string, Json>;

// OpenAPI schema of an array of items
const arrayOf = ( items: Json ): Json => ( { type: "array", items } );

// OpenAPI schema of every type: the single kinds, and the arrays ("integer[]"...)
const SCHEMAS: Record<ArgType, Json> = {
	...SCALARS,
	"string[]": arrayOf( SCALARS.string ),
	"number[]": arrayOf( SCALARS.number ),
	"integer[]": arrayOf( SCALARS.integer ),
	"uuid[]": arrayOf( SCALARS.uuid ),
	"boolean[]": arrayOf( SCALARS.boolean ),
	"object[]": arrayOf( SCALARS.object ),
};

// reader method -> where the value it reads comes from
const READERS: Record<string, "path" | "query" | "body"> = {
	paramValue: "path",
	queryValue: "query",
	bodyValue: "body",
};

// EndPoints method -> HTTP method
const HTTP_METHODS: Record<string, Method> = {
	get: "get",
	post: "post",
	put: "put",
	patch: "patch",
	del: "delete",
};

/**
 * A value read by a handler (paramValue, bodyValue or queryValue).
 */
interface Value {
	where: "path" | "query" | "body";	// where it is read
	name: string;						// its name
	type: ArgType;						// its type, "string" when not given
	// its options, literal values only (the validator is not described)
	options: Partial<Record<keyof ValueType, unknown>>;
}

/**
 * A file field declared to filesOf.
 */
interface FileField {
	name: string;		// name of the field
	maxBytes: number;	// size limit; null when not a literal
	types: string[];	// accepted content types, empty for any
	required: boolean;	// false only for required: false
}

/**
 * What a handler does: values read, files received, statuses answered.
 */
interface Usage {
	values: Value[];					// each place and name once, in the order read
	files: FileField[];					// the fields of filesOf
	statuses: Map<number, Set<string>>;	// code -> messages
}

/**
 * A route group, as far as the document needs it.
 */
interface Group {
	prefix: string;		// path of the group (/api/v1)
	guarded: boolean;	// true for RouteGroup.guarded
}

/**
 * Writes the OpenAPI document of a project from its tsconfig, without running anything.
 * Returns the document and the warnings about what could not be read. Throws on an
 * unreadable tsconfig, or when typescript is not found.
 */
export async function apidoc( project: string ): Promise<{ doc: Json, warnings: string[] }> {
	// the compiler of the project, from the folder of its tsconfig
	const tsconfig = resolve( project );
	const root = dirname( tsconfig );
	const ts = await loadTypescript( root );

	// its tsconfig: throws when it cannot be read
	const read = ts.readConfigFile( tsconfig, ts.sys.readFile );
	if( read.error ) {
		throw new Error( ts.flattenDiagnosticMessageText( read.error.messageText, "\n" ) );
	}

	// the program, and the scanner that reads it
	const parsed = ts.parseJsonConfigFileContent( read.config, ts.sys, root );
	const program = ts.createProgram( parsed.fileNames, parsed.options );
	const scanner = new ApiScanner( ts, program.getTypeChecker( ), root );

	// only the files of the project hold its groups (the framework has none)
	for( const file of parsed.fileNames ) {
		scanner.scanFile( program.getSourceFile( file ) );
	}

	// the document, named after the package of the project
	const doc = scanner.document( readPackage( root ) );
	return { doc, warnings: scanner.warnings };
}

/**
 * Loads the compiler of the project first (its tsconfig is written for it), else ours.
 * Throws when neither is found.
 */
async function loadTypescript( root: string ): Promise<typeof TS> {
	// the project, then z4js: the first one that resolves typescript
	for( const from of [join( root, "package.json" ), import.meta.url] ) {
		let path: string;
		try {
			path = createRequire( from ).resolve( "typescript" );
		}
		catch {
			continue;
		}

		const loaded = await import( pathToFileURL( path ).href );
		return loaded.default;
	}

	// none: throws
	throw new Error( "typescript not found: npm install -D typescript" );
}

/**
 * Reads the package.json of the project, for the name and version of the document.
 * Returns an empty object when it cannot be read.
 */
function readPackage( root: string ): Json {
	try {
		return JSON.parse( readFileSync( join( root, "package.json" ), "utf-8" ) );
	}
	catch {
		return {};
	}
}

// ### ApiScanner ##############################################################

/**
 * Walks the sources with the type checker and collects the operations of the document.
 */
class ApiScanner {
	readonly warnings: string[] = [];	// "file:line: message", in the order found
	private readonly _paths: Json = {};	// paths of the document: path -> method -> operation
	private _secured = false;			// a guarded operation was found: the bearer scheme is declared

	/**
	 * A scanner of the program the checker reads. root is the folder of the tsconfig:
	 * the warnings name their files from it.
	 */
	constructor( private readonly _ts: typeof TS, private readonly _checker: TS.TypeChecker,
		private readonly _root: string ) {
	}

	/**
	 * Finds the groups of a source file, and describes what they mount.
	 */
	scanFile( file: TS.SourceFile ) {
		this._forEachNode( file, node => {
			// group.add( ... ), whatever gives the group
			if( this._ts.isCallExpression( node ) && this._calledMember( node, "RouteGroup" ) === "add" ) {
				this._scanMount( node );
			}
		} );
	}

	/**
	 * The OpenAPI document of everything scanned, named by the package.json of the project.
	 */
	document( pkg: Json ): Json {
		// the bearer scheme, declared only when an operation is guarded
		const securitySchemes = { bearer: { type: "http", scheme: "bearer" } };
		const components = this._secured ? { components: { securitySchemes } } : {};

		return {
			openapi: "3.0.3",
			info: { title: pkg.name ?? "api", version: pkg.version ?? "0.0.0" },
			...components,
			paths: this._paths,
		};
	}

	/**
	 * Describes what a group mounts, group.add( "/notes", notesEP ): the routes of an
	 * EndPoints, or the endpoints of a Channel.
	 */
	private _scanMount( call: TS.CallExpression ) {
		// the group, the mount path and the class mounted: warns and returns when one of
		// them is not understood
		const group = this._groupOf( ( call.expression as TS.PropertyAccessExpression ).expression );
		const mount = this._text( call.arguments[0] );
		const cls = this._classOf( call.arguments[1] );
		const isUnderstood = !!group && mount !== null && !!cls;
		if( !isUnderstood ) {
			this._warn( call, "mounted object not understood: ignored" );
			return;
		}

		// the routes declared by the class and its ancestors, by the kind of its base
		const base = joinPath( group.prefix, mount );
		const kind = this._kindOf( cls );

		for( const c of this._lineage( cls ) ) {
			this._forEachCall( c, ( route, member, owner ) => {
				const isHttpRoute = kind === "http" && owner === "EndPoints" && !!HTTP_METHODS[member];
				const isSocket = kind === "ws" && owner === "Channel" && member === "route";
				if( isHttpRoute ) {
					this._addRoute( group, base, HTTP_METHODS[member], route );
				}
				else if( isSocket ) {
					this._addSocket( group, base, route );
				}
			} );
		}
	}

	/**
	 * Describes a route of an EndPoints: its parameters, its body and its answers, read
	 * from its handler and its filters.
	 */
	private _addRoute( group: Group, base: string, method: string, call: TS.CallExpression ) {
		// the path must be a literal: warns and returns otherwise
		const path = this._text( call.arguments[0] );
		if( path === null ) {
			this._warn( call, "route path is not a literal: route ignored" );
			return;
		}

		// what the handler reads and answers; a handler not found warns, the route is kept
		const handler = this._functionOf( call.arguments[1] );
		if( !handler ) {
			this._warn( call, "handler not found: parameters unknown" );
		}

		const usage: Usage = { values: [], files: [], statuses: new Map( ) };
		if( handler ) {
			this._scanHandler( handler, usage, new Set( ) );
		}

		// its filters: the guard makes it guarded, even in an unprotected group
		const filters = this._filtersOf( call.arguments[2] );
		const guarded = group.guarded || filters.has( "Auth.guard" );
		const full = joinPath( base, path );

		// the operation: its tag, the comment of its handler, its security
		const op: Json = { tags: [base] };

		const description = handler && this._commentOf( handler );
		if( description ) {
			op.description = description;
		}

		if( guarded ) {
			op.security = [{ bearer: [] }];
			this._secured = true;
		}

		// every :name of the path, typed by its paramValue when there is one
		const parameters: Json[] = [...full.matchAll( PARAM_RE )].map( m => {
			const name = m[0].slice( 1 );
			const value = usage.values.find( v => v.where === "path" && v.name === name );
			const schema = value ? this._schemaOf( value ) : SCHEMAS.string;
			return { name, in: "path", required: true, schema };
		} );

		// then every value of queryValue
		for( const v of usage.values.filter( v => v.where === "query" ) ) {
			parameters.push( { name: v.name, in: "query", required: this._required( v ), schema: this._schemaOf( v ) } );
		}

		// described only when there are some
		if( parameters.length ) {
			op.parameters = parameters;
		}

		// the body, when the handler reads one; with files, it is multipart: the files and
		// the text fields side by side
		const body = usage.values.filter( v => v.where === "body" );
		const hasBody = body.length > 0 || usage.files.length > 0;
		if( hasBody ) {
			const required = [
				...usage.files.filter( f => f.required ).map( f => f.name ),
				...body.filter( v => this._required( v ) ).map( v => v.name ),
			];

			const fileProperties = usage.files.map( f => {
				const limit = f.maxBytes === null ? "" : `at most ${f.maxBytes} bytes`;
				const types = f.types.length ? `type ${f.types.join( " or " )}` : "";
				const description = [limit, types].filter( Boolean ).join( ", " );
				return [f.name, { type: "string", format: "binary", description }];
			} );

			const valueProperties = body.map( v => [v.name, this._schemaOf( v )] );
			const properties = Object.fromEntries( [...fileProperties, ...valueProperties] );

			const contentType = usage.files.length ? "multipart/form-data" : "application/json";
			const schema = {
				type: "object",
				properties,
				...( required.length ? { required } : {} ),
			};

			op.requestBody = {
				required: required.length > 0,
				content: { [contentType]: { schema } },
			};
		}

		// statuses known by construction: the success (a 2xx of the handler, else 200),
		// values read, files, guard, step-up, rate limiter
		const statuses = usage.statuses;
		const success = [...statuses.keys( )].find( c => c >= 200 && c < 300 ) ?? 200;
		addStatus( statuses, success );

		const readsInput = usage.values.length > 0 || usage.files.length > 0;
		if( readsInput ) {
			addStatus( statuses, 400 );
		}

		if( usage.files.length ) {
			addStatus( statuses, 413 );
		}

		const checksTypes = usage.files.some( f => f.types.length > 0 );
		if( checksTypes ) {
			addStatus( statuses, 415 );
		}

		if( guarded ) {
			addStatus( statuses, 401 );
		}

		if( filters.has( "Auth.stepUp" ) ) {
			addStatus( statuses, 403, "step-up required" );
		}

		if( filters.has( "RateLimiter.filter" ) ) {
			addStatus( statuses, 429 );
		}

		// the answers by code: their messages, else the standard text of the code
		const codes = [...statuses.keys( )].sort( );
		op.responses = Object.fromEntries( codes.map( code => {
			const messages = [...statuses.get( code )].join( " / " );
			return [code, { description: messages || statusText( code ) }];
		} ) );

		this._addOperation( full, method, op, call );
	}

	/**
	 * Describes a WebSocket endpoint: in a guarded group, a POST on the same path gives a
	 * ticket first.
	 */
	private _addSocket( group: Group, base: string, call: TS.CallExpression ) {
		// the path must be a literal: warns and returns otherwise
		const path = this._text( call.arguments[0] );
		if( path === null ) {
			this._warn( call, "endpoint path is not a literal: endpoint ignored" );
			return;
		}

		// the upgrade, a GET
		const full = joinPath( base, path );
		const upgrade: Json = {
			tags: [base],
			summary: "WebSocket endpoint (upgrade)",
			responses: { 101: { description: "Switching Protocols" } },
		};

		// guarded: the upgrade needs a ticket, given by a POST described first
		if( group.guarded ) {
			this._secured = true;
			upgrade.parameters = [{ name: "ticket", in: "query", required: true, schema: SCHEMAS.string }];

			const ticketSchema = {
				type: "object",
				properties: { ticket: SCHEMAS.string },
				required: ["ticket"],
			};

			this._addOperation( full, "post", {
				tags: [base],
				summary: "WebSocket ticket",
				description: "one-time ticket: open the socket on the same path with ?ticket= within a second",
				security: [{ bearer: [] }],
				responses: {
					200: { description: "OK", content: { "application/json": { schema: ticketSchema } } },
					401: { description: statusText( 401 ) },
				},
			}, call );
		}

		this._addOperation( full, "get", upgrade, call );
	}

	/**
	 * Adds an operation to the document, unless its path and method are already
	 * described: warns then, the first one stays.
	 */
	private _addOperation( path: string, method: string, op: Json, at: TS.Node ) {
		// the OpenAPI path: :name becomes {name}
		const key = path.replace( PARAM_RE, m => `{${m.slice( 1 )}}` );
		const item = this._paths[key] ??= {};

		// already described: warns and returns
		if( item[method] ) {
			this._warn( at, `${method.toUpperCase( )} ${path} already described: ignored` );
			return;
		}

		item[method] = op;
	}

	/**
	 * Collects the values read and the statuses answered by a handler, and by the
	 * methods of the EndPoints it calls. seen holds the functions already read.
	 */
	private _scanHandler( fn: TS.Node, usage: Usage, seen: Set<TS.Node> ) {
		// marked first: a method that calls itself, or calls back, is not read again
		seen.add( fn );

		// every call and every new of its body
		this._forEachNode( fn, node => {
			// a call: a value read or files (a method of Ctx), a status, or a method of the
			// EndPoints, read too
			if( this._ts.isCallExpression( node ) ) {
				const member = this._calledMember( node, "Ctx" );
				const isStatusCall = this._ts.isPropertyAccessExpression( node.expression ) && node.expression.name.text === "status";
				if( READERS[member] ) {
					this._readValue( node, READERS[member], usage );
				}
				else if( member === "filesOf" ) {
					this._readFiles( node, usage );
				}
				// ctx.status( 201 )
				else if( isStatusCall ) {
					const code = this._literal( node.arguments[0] );
					if( typeof code === "number" ) {
						addStatus( usage.statuses, code );
					}
				}
				else if( this._isThisMember( node.expression ) ) {
					const callee = this._functionOf( node.expression );
					const isUnreadMethod = !!callee && !seen.has( callee ) && !this._isFramework( callee );
					if( isUnreadMethod ) {
						this._scanHandler( callee, usage, seen );
					}
				}
			}
			// new HttpError( 404, "message" ): its status, with its message when literal
			else if( this._ts.isNewExpression( node ) ) {
				const isHttpError = this._classOf( node )?.name?.text === "HttpError";
				if( isHttpError ) {
					const code = this._literal( node.arguments?.[0] );
					const message = this._literal( node.arguments?.[1] );
					if( typeof code === "number" ) {
						addStatus( usage.statuses, code, typeof message === "string" ? message : "" );
					}
				}
			}
		} );
	}

	/**
	 * Reads the file fields declared to filesOf, each an object literal:
	 * ctx.filesOf( { data: { maxBytes: 1000, types: ["text/csv"] } } )
	 */
	private _readFiles( call: TS.CallExpression, usage: Usage ) {
		// the fields must be an object literal: warns and returns otherwise
		const spec = call.arguments[0];
		if( !spec || !this._ts.isObjectLiteralExpression( spec ) ) {
			this._warn( call, "files are not an object literal: ignored" );
			return;
		}

		for( const prop of spec.properties ) {
			// each field must be an object literal: warns and skips it otherwise
			const name = prop.name && ( this._ts.isIdentifier( prop.name ) || this._ts.isStringLiteral( prop.name ) ) ? prop.name.text : null;
			const def = this._ts.isPropertyAssignment( prop ) ? prop.initializer : null;
			if( !name || !def || !this._ts.isObjectLiteralExpression( def ) ) {
				this._warn( prop, "file field is not literal: ignored" );
				continue;
			}

			// the value given to an option of the field, null when absent or not a plain
			// assignment
			const option = ( key: string ) => {
				const p = def.properties.find( x => x.name?.getText( ) === key );
				return p && this._ts.isPropertyAssignment( p ) ? p.initializer : null;
			};

			// its size limit, and its types (the literal ones)
			const maxBytes = this._literal( option( "maxBytes" ) );
			const typesExpr = option( "types" );
			let types: string[] = [];
			if( typesExpr && this._ts.isArrayLiteralExpression( typesExpr ) ) {
				types = typesExpr.elements.map( e => this._text( e ) ).filter( t => t !== null );
			}

			// a maxBytes that is not a literal warns: the field is kept, without a limit
			if( typeof maxBytes !== "number" ) {
				this._warn( prop, `maxBytes of "${name}" is not a literal` );
			}

			// the field, required unless required: false
			const limit = typeof maxBytes === "number" ? maxBytes : null;
			const required = this._literal( option( "required" ) ) !== false;
			usage.files.push( { name, maxBytes: limit, types, required } );
		}
	}

	/**
	 * Reads a value of paramValue, bodyValue or queryValue, kept once per place and name:
	 * ctx.bodyValue( "title", "string", { maxlength: 100 } )
	 */
	private _readValue( call: TS.CallExpression, where: Value["where"], usage: Usage ) {
		const [nameArg, typeArg, optionsArg] = call.arguments;

		// the name must be a literal: warns and returns otherwise
		const name = this._text( nameArg );
		if( name === null ) {
			this._warn( call, "value name is not a literal: value ignored" );
			return;
		}

		// the type, "string" when not given, must be a known literal: warns and returns
		// otherwise
		const type = ( typeArg ? this._text( typeArg ) : "string" ) as ArgType;
		if( !SCHEMAS[type] ) {
			this._warn( call, `type of "${name}" is not a literal: value ignored` );
			return;
		}

		// its options: warns and ignores them when not an object literal, and each option
		// that is not a literal
		const options: Value["options"] = {};
		if( optionsArg ) {
			if( !this._ts.isObjectLiteralExpression( optionsArg ) ) {
				this._warn( call, `options of "${name}" are not an object literal: ignored` );
			}
			else {
				for( const prop of optionsArg.properties ) {
					// its key; the validator is code: nothing to describe, skipped
					const key = prop.name && this._ts.isIdentifier( prop.name ) ? prop.name.text as keyof ValueType : null;
					if( key === "validator" ) {
						continue;
					}

					// its value must be a literal: warns and skips it otherwise
					const value = this._ts.isPropertyAssignment( prop ) ? this._literal( prop.initializer ) : undefined;
					const isLiteral = !!key && value !== undefined;
					if( !isLiteral ) {
						this._warn( prop, `option of "${name}" is not a literal: ignored` );
						continue;
					}

					options[key] = value;
				}
			}
		}

		// kept the first time its place and name are read
		const alreadyRead = usage.values.some( v => v.where === where && v.name === name );
		if( !alreadyRead ) {
			usage.values.push( { where, name, type, options } );
		}
	}

	/**
	 * OpenAPI schema of a value: the schema of its type, with the constraints of its
	 * options.
	 */
	private _schemaOf( v: Value ): Json {
		// a copy of the schema of its type
		const o = v.options;
		const schema: Json = { ...SCHEMAS[v.type] };

		// the constraints the options give
		if( o.maxlength !== undefined ) {
			schema.maxLength = o.maxlength;
		}

		if( o.minval !== undefined ) {
			schema.minimum = o.minval;
		}

		if( o.maxval !== undefined ) {
			schema.maximum = o.maxval;
		}

		if( o.nullable ) {
			schema.nullable = true;
		}

		if( o.default !== undefined ) {
			schema.default = o.default;
		}

		// what they do to the value, after the description of the type
		const notes = [o.trim && "trimmed", o.truncate && "truncated to its maximum length"].filter( Boolean );
		if( notes.length ) {
			schema.description = [schema.description, ...notes].filter( Boolean ).join( ", " );
		}

		return schema;
	}

	/**
	 * True unless the value is read with required: false.
	 */
	private _required( v: Value ): boolean {
		return v.options.required !== false;
	}

	// ### Groups, classes, functions ##########################################

	/**
	 * Prefix and protection of the group an expression designates:
	 * RouteGroup.guarded( "/api", guard ), a chain of add( ), or a variable holding one.
	 * Returns null when not understood.
	 */
	private _groupOf( expr: TS.Expression ): Group {
		// without its parentheses, casts and !
		expr = this._skip( expr );

		// a call: an add( ) gives its group, a creation gives the group created; returns
		// null for any other call, or a prefix that is not a literal
		if( this._ts.isCallExpression( expr ) ) {
			const member = this._calledMember( expr, "RouteGroup" );
			if( member === "add" ) {
				return this._groupOf( ( expr.expression as TS.PropertyAccessExpression ).expression );
			}

			const isCreation = member === "guarded" || member === "unprotected";
			if( isCreation ) {
				const prefix = this._text( expr.arguments[0] );
				if( prefix === null ) {
					return null;
				}

				return { prefix, guarded: member === "guarded" };
			}

			return null;
		}

		// a variable or a property: the group of the value it was given, null when unknown
		const source = this._sourceOf( expr );
		return source ? this._groupOf( source ) : null;
	}

	/**
	 * Class of the EndPoints or Channel an expression gives: its type, or when the type
	 * is only the base class (readonly endPoints: EndPoints), the value it was given.
	 */
	private _classOf( expr: TS.Expression ): TS.ClassDeclaration {
		// no expression: returns null
		if( !expr ) {
			return null;
		}

		// the class of its type, when it is a class of the application
		const symbol = this._checker.getTypeAtLocation( expr ).getSymbol( );
		const decl = symbol?.declarations?.find( d => this._ts.isClassDeclaration( d ) ) as TS.ClassDeclaration;
		const isAppClass = !!decl && !this._isFramework( decl );
		if( isAppClass ) {
			return decl;
		}

		// else the class of the value it was given, or the framework class when unknown
		const source = this._sourceOf( this._skip( expr ) );
		return source ? this._classOf( source ) : decl;
	}

	/**
	 * The expression a variable or a property was given: its initializer, or the
	 * this.name = ... of the constructor. Returns null when not found.
	 */
	private _sourceOf( expr: TS.Expression ): TS.Expression {
		// its declaration: returns null without one
		const node = this._ts.isPropertyAccessExpression( expr ) ? expr.name : expr;
		const decl = this._symbolOf( node )?.valueDeclaration;
		if( !decl ) {
			return null;
		}

		// declared with a value: the value
		if( ( this._ts.isVariableDeclaration( decl ) || this._ts.isPropertyDeclaration( decl ) ) && decl.initializer ) {
			return decl.initializer;
		}

		// a property without value: the last this.name = ... of its class
		if( this._ts.isPropertyDeclaration( decl ) && this._ts.isClassDeclaration( decl.parent ) ) {
			const name = decl.name.getText( );
			let found: TS.Expression = null;
			this._forEachNode( decl.parent, n => {
				if( this._ts.isBinaryExpression( n ) && n.operatorToken.kind === this._ts.SyntaxKind.EqualsToken &&
					this._isThisMember( n.left ) && n.left.name.text === name ) {
					found = n.right;
				}
			} );

			return found;
		}

		return null;
	}

	/**
	 * "http" for an EndPoints, "ws" for a Channel.
	 */
	private _kindOf( cls: TS.ClassDeclaration ): "http" | "ws" {
		const top = this._lineage( cls ).at( -1 );
		const base = this._baseOf( top );
		return base?.name?.text === "Channel" ? "ws" : "http";
	}

	/**
	 * The class and its ancestors, up to the framework base (excluded).
	 */
	private _lineage( cls: TS.ClassDeclaration ): TS.ClassDeclaration[] {
		const list: TS.ClassDeclaration[] = [];

		for( let c = cls; c && !this._isFramework( c ); c = this._baseOf( c ) ) {
			list.push( c );
		}

		return list;
	}

	/**
	 * The class a class extends, null for none.
	 */
	private _baseOf( cls: TS.ClassDeclaration ): TS.ClassDeclaration {
		const extendsClause = cls.heritageClauses?.find( h => h.token === this._ts.SyntaxKind.ExtendsKeyword );
		const ext = extendsClause?.types[0];
		return ext ? this._classOf( ext.expression ) : null;
	}

	/**
	 * True for a node of a framework class: EndPoints or Channel, declared in its
	 * endpoints.ts or ws.ts.
	 */
	private _isFramework( node: TS.Node ): boolean {
		// the class of the node
		const cls = this._ts.isClassDeclaration( node ) ? node : this._ts.findAncestor( node, this._ts.isClassDeclaration );
		const name = cls?.name?.text;

		// another name: returns false
		const isBaseName = name === "EndPoints" || name === "Channel";
		if( !isBaseName ) {
			return false;
		}

		// the name of a base, declared in the framework file
		const file = cls.getSourceFile( ).fileName;
		return /[\\/](endpoints|ws)\.ts$/.test( file );
	}

	/**
	 * Body of the function an expression designates: this.on_item, an arrow function...
	 * Returns null when not found.
	 */
	private _functionOf( expr: TS.Expression ): TS.Node {
		// a function written there
		expr = this._skip( expr );
		if( this._ts.isFunctionLike( expr ) ) {
			return expr;
		}

		// a method
		const node = this._ts.isPropertyAccessExpression( expr ) ? expr.name : expr;
		const decl = this._symbolOf( node )?.valueDeclaration;
		if( decl && this._ts.isMethodDeclaration( decl ) ) {
			return decl;
		}

		// a property given a function
		if( decl && this._ts.isPropertyDeclaration( decl ) && decl.initializer && this._ts.isFunctionLike( decl.initializer ) ) {
			return decl.initializer;
		}

		return null;
	}

	/**
	 * The recognized filters of a route: "Auth.guard", "Auth.stepUp",
	 * "RateLimiter.filter".
	 */
	private _filtersOf( options: TS.Expression ): Set<string> {
		const found = new Set<string>( );

		// no options object literal: returns none
		if( !options || !this._ts.isObjectLiteralExpression( options ) ) {
			return found;
		}

		// no filter option: returns none
		const prop = options.properties.find( p => p.name?.getText( ) === "filter" );
		if( !prop || !this._ts.isPropertyAssignment( prop ) ) {
			return found;
		}

		// one filter or an array of them: each Owner.member whose owner is known
		const init = prop.initializer;
		const filters = this._ts.isArrayLiteralExpression( init ) ? init.elements : [init];

		for( const f of filters ) {
			if( this._ts.isPropertyAccessExpression( f ) ) {
				const owner = this._ownerOf( f.name );
				if( owner ) {
					found.add( `${owner}.${f.name.text}` );
				}
			}
		}

		return found;
	}

	// ### Small helpers #######################################################

	/**
	 * Name of the member called when it belongs to the given class (this.get -> "get"
	 * for "EndPoints"), null otherwise.
	 */
	private _calledMember( call: TS.CallExpression, cls: string ): string {
		// not a member: returns null
		const callee = call.expression;
		if( !this._ts.isPropertyAccessExpression( callee ) ) {
			return null;
		}

		// a member of the class
		const isOwned = this._ownerOf( callee.name ) === cls;
		return isOwned ? callee.name.text : null;
	}

	/**
	 * Name of the class that declares a member, null when not a class member.
	 */
	private _ownerOf( name: TS.Node ): string {
		const decl = this._symbolOf( name )?.declarations?.[0];
		const cls = decl && this._ts.findAncestor( decl, this._ts.isClassDeclaration );
		return cls?.name?.text ?? null;
	}

	/**
	 * Symbol of a node, through the import aliases.
	 */
	private _symbolOf( node: TS.Node ): TS.Symbol {
		const sym = this._checker.getSymbolAtLocation( node );
		const isAlias = !!sym && ( sym.flags & this._ts.SymbolFlags.Alias ) !== 0;
		return isAlias ? this._checker.getAliasedSymbol( sym ) : sym;
	}

	/**
	 * Calls of the methods of the class in its own code: this.get( ... ), this.route( ... ).
	 */
	private _forEachCall( cls: TS.ClassDeclaration, fn: ( call: TS.CallExpression, member: string, owner: string ) => void ) {
		this._forEachNode( cls, n => {
			if( this._ts.isCallExpression( n ) && this._isThisMember( n.expression ) ) {
				fn( n, n.expression.name.text, this._ownerOf( n.expression.name ) );
			}
		} );
	}

	/**
	 * True for this.name.
	 */
	private _isThisMember( expr: TS.Expression ): expr is TS.PropertyAccessExpression {
		return this._ts.isPropertyAccessExpression( expr ) && expr.expression.kind === this._ts.SyntaxKind.ThisKeyword;
	}

	/**
	 * Calls fn on every node under root (root excluded), depth first.
	 */
	private _forEachNode( root: TS.Node, fn: ( node: TS.Node ) => void ) {
		const visit = ( node: TS.Node ) => {
			fn( node );
			this._ts.forEachChild( node, visit );
		};

		this._ts.forEachChild( root, visit );
	}

	/**
	 * Value of a literal or of a constant (its literal type): string, number, boolean,
	 * null. Returns undefined for anything else.
	 */
	private _literal( expr: TS.Expression ): unknown {
		// no expression: undefined
		if( !expr ) {
			return undefined;
		}

		// null
		if( expr.kind === this._ts.SyntaxKind.NullKeyword ) {
			return null;
		}

		// a string or a number
		const type = this._checker.getTypeAtLocation( expr );
		if( type.isStringLiteral( ) || type.isNumberLiteral( ) ) {
			return type.value;
		}

		// true or false
		if( type.flags & this._ts.TypeFlags.BooleanLiteral ) {
			return this._checker.typeToString( type ) === "true";
		}

		return undefined;
	}

	/**
	 * Value of a string literal or constant, null for anything else.
	 */
	private _text( expr: TS.Expression ): string {
		const value = this._literal( expr );
		return typeof value === "string" ? value : null;
	}

	/**
	 * The expression inside ( x ), x as T, x!
	 */
	private _skip( expr: TS.Expression ): TS.Expression {
		while( this._ts.isParenthesizedExpression( expr ) || this._ts.isAsExpression( expr ) || this._ts.isNonNullExpression( expr ) ) {
			expr = expr.expression;
		}

		return expr;
	}

	/**
	 * The line or block comments just above a method, without their marks. Returns null
	 * for no comment, or a function that is not a method.
	 */
	private _commentOf( fn: TS.Node ): string {
		// a method only: returns null otherwise
		const node = this._ts.isMethodDeclaration( fn ) ? fn : null;
		if( !node ) {
			return null;
		}

		// each comment above it, without its /* and */, its // and its leading *
		const text = node.getSourceFile( ).text;
		const ranges = this._ts.getLeadingCommentRanges( text, node.getFullStart( ) ) ?? [];
		const comments = ranges.map( r => {
			const body = text.slice( r.pos, r.end ).replace( /^\/\*+|\*+\/$/g, "" );
			const lines = body.split( /\r?\n/ ).map( l => l.replace( /^\s*(\/\/|\*)?\s?/, "" ).trimEnd( ) );
			return lines.join( "\n" );
		} );

		// joined, null when empty
		return comments.join( "\n" ).trim( ) || null;
	}

	/**
	 * Adds a warning, located at a node: "file:line: message".
	 */
	private _warn( node: TS.Node, message: string ) {
		const file = node.getSourceFile( );
		const { line } = file.getLineAndCharacterOfPosition( node.getStart( ) );
		const where = relative( this._root, file.fileName );
		this.warnings.push( `${where}:${line + 1}: ${message}` );
	}
}

/**
 * Adds a status, and its message when not empty, to the statuses of a route.
 */
function addStatus( statuses: Map<number, Set<string>>, code: number, message = "" ) {
	const set = statuses.get( code ) ?? new Set( );
	if( message ) {
		set.add( message );
	}

	statuses.set( code, set );
}
