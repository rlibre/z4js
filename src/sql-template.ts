/**
 *     _____ __
 *    |__   /  / _
 *      /  /  /_| |_
 *     /  /\____   _|
 *    /_____|   |_|
 *
 * @file sql-template.ts
 * @author Etienne Cochard
 *
 * @copyright (c) 2026 R-libre ingenierie
 *
 * Use of this source code is governed by an MIT-style license
 * that can be found in the LICENSE file or at https://opensource.org/licenses/MIT.
 **/

// The tagged template queries of the drivers of z4js (SQLite, MySQL), in the style of
// postgres.js: a query is lazy, runs when awaited, and a query used inside another one
// is inlined. Values are always bound as parameters ("?"), never written into the SQL
// text. sql( value, ...columns ) makes a helper, rendered according to the keyword
// before it:
//
//   sql`select * from ${sql( "notes" )}`                  identifier
//   sql`... where id in ${sql( [1, 2] )}`                 (?, ?)
//   sql`insert into t ${sql( obj, "a", "b" )}`            ("a", "b") values (?, ?)
//   sql`update t set ${sql( obj, "a" )} where ...`        "a" = ?
//   sql`select ${sql( ["id", "title"] )} from t`          "id", "title"
//
// What differs between the drivers is given by TemplateRules: the quote of the
// identifiers, the conversion of the values.

import { isPlainObject } from "./tools";

// ### Types ####################################################################

export type Row = Record<string, unknown>;

/**
 * What a query returns besides its rows.
 */
export interface ResultMeta {
	// rows returned, or rows changed for a statement that returns nothing
	count: number;
	// set by statements that return nothing (insert without returning...): the rowid in
	// SQLite, LAST_INSERT_ID( ) in MySQL
	lastInsertRowid: number | bigint;
}

export type Result<T extends readonly object[] = Row[]> = T & ResultMeta;

/**
 * What differs from one driver to another in the compilation of a template.
 */
export interface TemplateRules {
	name: string;			// of the driver, prefix of the error messages ("sqlite")
	quote: string;			// quote of the identifiers: '"' or '`'

	/**
	 * The value as the driver binds it. Throws a TypeError for a value it refuses: the
	 * message gives its position (pos, from 1) and kind, never the value.
	 */
	convert( v: unknown, pos: number ): unknown;
}

/**
 * A compiled query.
 */
export interface Compiled {
	text: string;		// SQL text, a "?" per parameter
	params: unknown[];	// the values, converted, in order
}

/**
 * Runs a template: given to a Query by its driver.
 */
export interface QueryRunner {
	/**
	 * Runs the template, gives its rows and its meta data.
	 */
	run( strings: TemplateStringsArray, values: readonly unknown[] ): Promise<Result>;
}

const HELPER_KEYWORDS = /\b(insert|update|set|values|in|select|returning)\b/gi;

// ### Transactions #############################################################

/**
 * A transaction or a savepoint of a driver: done once it is committed, rolled back or
 * timed out. A query made on it afterwards is refused.
 */
export interface TransactionState {
	done: boolean;				// committed, rolled back or timed out
	parent: TransactionState;	// the transaction of a savepoint, null for a transaction
}

/**
 * True while the transaction and all its parents are running.
 */
export function isActive( t: TransactionState ): boolean {
	for( let x: TransactionState = t; x; x = x.parent ) {
		if( x.done ) {
			return false;
		}
	}

	return true;
}

// ### Query and helper #########################################################

/**
 * A query, lazy like in postgres.js: runs when awaited, or is inlined when used inside
 * another query.
 */
export class Query<T extends readonly object[] = Row[]> implements PromiseLike<Result<T>> {
	private _promise: Promise<Result<T>> = null;	// the execution, started by the first await

	/**
	 * A query run by runner (a connection or a transaction of a driver).
	 */
	constructor( private readonly _runner: QueryRunner, readonly strings: TemplateStringsArray, readonly values: readonly unknown[] ) {
	}

	/**
	 * Runs the query (once) and gives its result.
	 */
	then<A = Result<T>, B = never>( onfulfilled?: ( ( value: Result<T> ) => A | PromiseLike<A> ),
		onrejected?: ( ( reason: unknown ) => B | PromiseLike<B> ) ): Promise<A | B> {
		return this._execute( ).then( onfulfilled, onrejected );
	}

	/**
	 * Runs the query (once) and catches its error.
	 */
	catch<B = never>( onrejected?: ( ( reason: unknown ) => B | PromiseLike<B> ) ): Promise<Result<T> | B> {
		return this._execute( ).catch( onrejected );
	}

	/**
	 * Runs the query (once), then onfinally whatever the outcome.
	 */
	finally( onfinally?: ( ( ) => void ) ): Promise<Result<T>> {
		return this._execute( ).finally( onfinally );
	}

	/**
	 * Starts the query the first time, the same promise afterwards.
	 */
	private _execute( ): Promise<Result<T>> {
		this._promise ??= this._runner.run( this.strings, this.values ) as unknown as Promise<Result<T>>;
		return this._promise;
	}
}

/**
 * Result of sql( value, ...columns ): rendered according to the keyword before it.
 */
export class Helper {
	/**
	 * Keeps the value and the columns, rendered when the query is compiled.
	 */
	constructor( readonly value: unknown, readonly columns: readonly unknown[] ) {
	}
}

/**
 * True if v is the strings of a tagged template.
 */
export function isTemplate( v: unknown ): v is TemplateStringsArray {
	return Array.isArray( v ) && Object.hasOwn( v, "raw" );
}

/**
 * The function sql of a driver: a template makes a Query run by runner, anything else a
 * Helper.
 */
export function makeTemplateFunction( runner: QueryRunner ) {
	return ( first: unknown, ...rest: unknown[] ): Query | Helper => {
		if( isTemplate( first ) ) {
			return new Query( runner, first, rest );
		}

		return new Helper( first, rest );
	};
}

// ### Compilation ##############################################################

/**
 * Compiles a template and its values: nested queries inlined, helpers rendered, every
 * other value converted and bound. Throws on a helper used where it has no meaning, or
 * a value the driver refuses.
 */
export function compile( strings: TemplateStringsArray, values: readonly unknown[], rules: TemplateRules ): Compiled {
	const compilation = new Compilation( rules );
	compilation.append( strings, values );
	return { text: compilation.text, params: compilation.params };
}

/**
 * The columns of a helper: the explicit ones win (they act as a whitelist), otherwise
 * the keys of the object.
 */
function columnsOf( row: Record<string, unknown>, columns: readonly unknown[] ): readonly unknown[] {
	return columns.length > 0 ? columns : Object.keys( row );
}

/**
 * The last helper keyword of the text (lower case), null if there is none.
 */
function lastKeyword( text: string ): string {
	let keyword: string = null;
	for( const m of text.matchAll( HELPER_KEYWORDS ) ) {
		keyword = m[1].toLowerCase( );
	}

	return keyword;
}

/**
 * The text and the parameters of a query being compiled.
 */
class Compilation {
	text = "";					// SQL text so far
	params: unknown[] = [];		// converted values so far

	/**
	 * A compilation with the rules of a driver.
	 */
	constructor( private readonly _rules: TemplateRules ) {
	}

	/**
	 * Appends a template and its values.
	 */
	append( strings: TemplateStringsArray, values: readonly unknown[] ): void {
		this.text += strings[0];

		for( let i = 0; i < values.length; i++ ) {
			const v = values[i];

			// a query inside a query: its text and its values, in place. throws on a helper
			// used where it has no meaning, or a value that cannot be bound
			if( v instanceof Query ) {
				this.append( v.strings, v.values );
			}
			else if( v instanceof Helper ) {
				this._renderHelper( v );
			}
			else {
				this.text += this._bind( v );
			}

			this.text += strings[i + 1];
		}
	}

	/**
	 * Binds a value as the next parameter; returns its placeholder. Throws for a value the
	 * driver refuses.
	 */
	private _bind( v: unknown ): string {
		this.params.push( this._rules.convert( v, this.params.length + 1 ) );
		return "?";
	}

	/**
	 * A quoted identifier, "schema"."name"; throws on an empty part or a NUL.
	 */
	private _ident( name: unknown ): string {
		const { name: driver, quote } = this._rules;
		if( typeof name !== "string" ) {
			throw new TypeError( `${driver}: identifier must be a string` );
		}

		// throws on an empty part or a NUL
		const parts = name.split( "." );
		const invalid = parts.some( p => p.length === 0 || p.includes( "\0" ) );
		if( invalid ) {
			throw new Error( `${driver}: invalid identifier` );
		}

		// the quote is doubled inside a part
		return parts.map( p => quote + p.replaceAll( quote, quote + quote ) + quote ).join( "." );
	}

	/**
	 * Renders a helper according to the keyword before it; throws where it has no meaning.
	 */
	private _renderHelper( h: Helper ): void {
		const { value, columns } = h;
		const ident = ( c: unknown ) => this._ident( c );
		const bind = ( v: unknown ) => this._bind( v );

		// sql( "name" ): an identifier, returns
		if( typeof value === "string" ) {
			this.text += ident( value );
			return;
		}

		// each keyword returns once its helper is rendered; a value it cannot render breaks
		// out of the switch, to the error
		const keyword = lastKeyword( this.text );

		switch( keyword ) {
			// in ${sql( [1, 2] )} -> (?, ?)   values ${sql( [[1, 2], [3, 4]] )} -> (?, ?), (?, ?)
			case "in":
			case "values": {
				const emptyValues = keyword === "values" && Array.isArray( value ) && value.length === 0;
				if( !Array.isArray( value ) || emptyValues ) {
					break;
				}

				// a list of rows, or one row: never both
				const nested = value.length > 0 && Array.isArray( value[0] );
				const mixed = value.some( r => Array.isArray( r ) !== nested );
				if( mixed ) {
					break;
				}

				const rows: unknown[][] = nested ? value : [value];
				this.text += rows.map( r => `(${r.map( bind ).join( ", " )})` ).join( ", " );
				return;
			}
			// select ${sql( ["a", "b"] )} -> "a", "b"
			case "select":
			case "returning": {
				let cols: readonly unknown[] = [];
				if( Array.isArray( value ) ) {
					cols = value;
				}
				else if( isPlainObject( value ) ) {
					cols = columnsOf( value, columns );
				}

				if( cols.length === 0 ) {
					break;
				}

				this.text += cols.map( ident ).join( ", " );
				return;
			}
			// insert into t ${sql( obj or [obj, ...], ...columns )} -> ("a", "b") values (?, ?), ...
			case "insert": {
				const rows = Array.isArray( value ) ? value : [value];
				const validRows = rows.length > 0 && rows.every( isPlainObject );
				if( !validRows ) {
					break;
				}

				const cols = columnsOf( rows[0], columns );
				if( cols.length === 0 ) {
					break;
				}

				// a missing column binds undefined, which is refused
				const names = cols.map( ident ).join( ", " );
				const tuples = rows.map( r => `(${cols.map( c => bind( r[c as string] ) ).join( ", " )})` ).join( ", " );
				this.text += `(${names}) values ${tuples}`;
				return;
			}
			// update t set ${sql( obj, ...columns )} -> "a" = ?, "b" = ?
			case "update":
			case "set": {
				if( !isPlainObject( value ) ) {
					break;
				}

				const cols = columnsOf( value, columns );
				if( cols.length === 0 ) {
					break;
				}

				this.text += cols.map( c => `${ident( c )} = ${bind( value[c as string] )}` ).join( ", " );
				return;
			}
		}

		// no keyword, or a value it cannot render: throws
		throw new Error( `${this._rules.name}: sql() helper not supported here (${keyword ?? "no keyword"})` );
	}
}
