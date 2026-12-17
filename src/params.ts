/**
 *     _____ __
 *    |__   /  / _
 *      /  /  /_| |_
 *     /  /\____   _|
 *    /_____|   |_|
 *
 * @file params.ts
 * @author Etienne Cochard
 *
 * @copyright (c) 2026 R-libre ingenierie
 *
 * Use of this source code is governed by an MIT-style license
 * that can be found in the LICENSE file or at https://opensource.org/licenses/MIT.
 **/

// Extraction and validation of one named value from route params, query string or
// body. This is what paramValue / bodyValue / queryValue of Ctx use.
//
// Conversions are intentionally tolerant (a number becomes a string, "yes"/"1" is
// true...), because URL parameters always arrive as strings. Everything else is
// strict: a bad value is a 400 that names the parameter and never echoes the value.

import { HttpError } from "./http-error";
import { ShapeError } from "./shared/shape";
import type { ObjectValidator } from "./shared/shape";
import { groupInt, isPlainObject, isString, isUUID, parseSqlDate, toUUID } from "./tools";
import type { UUID } from "./tools";

/**
 * TypeScript type of the value returned for each kind of parameter ("enum": the union
 * of its values, given by the signature of the readers, see EnumMode).
 */
interface ScalarTypes {
	"string": string;				// text; a number is accepted and converted
	"number": number;				// finite number
	"integer": number;				// safe integer
	"boolean": boolean;				// true / false, yes / no, 1 / 0
	"object": Record<string, any>;	// plain object (typed by its Shape if any)
	"any": any;						// the raw value, unchecked
	"uuid": UUID;					// UUID, in lowercase
	"enum": string;					// one of the values of the options
	"date": Date;					// timestamp in ms, or a text Date can read
	"sql-date": Date;				// YYYY-MM-DD
	"sql-datetime": Date;			// YYYY-MM-DD HH:MM:SS
	"time": string;					// HH:MM or HH:MM:SS, kept as text
}

type ScalarType = keyof ScalarTypes;

// the kinds that also exist as arrays ("integer[]"...): each item is converted and
// validated with the options
const ARRAY_ITEMS = ["string", "number", "integer", "uuid", "boolean", "object"] as const satisfies readonly ScalarType[];

// TypeScript type of the value returned for each kind, arrays included
export type ArgTypes = ScalarTypes & { [K in typeof ARRAY_ITEMS[number] as `${K}[]`]: ScalarTypes[K][] };

// the kinds of parameter: "string", "integer[]"...
export type ArgType = keyof ArgTypes;

/**
 * The options of a parameter.
 */
export interface ValueType {
	required?: boolean;			// default true
	nullable?: boolean;			// null accepted, and returned as is
	default?: unknown;			// returned when the value is absent and not required
	maxlength?: number;			// strings: length in characters (like the database counts them)
	truncate?: boolean;			// strings: cut to maxlength instead of rejecting
	trim?: boolean;				// strings
	minval?: number;			// numbers
	maxval?: number;			// numbers
	utc?: boolean;				// sql-date, sql-datetime: build the Date in UTC (local time otherwise)
	values?: readonly string[];	// enum: the accepted values (required, see EnumMode)
	maxitems?: number;			// arrays: default MAX_ITEMS
	// last word: checked on the converted value (each item for arrays)
	validator?: ( data: unknown ) => boolean;
}

// the options of an "enum": values required, the result is their union ("open" | "closed"),
// without "as const". forgetting them is a compile error, not a 500 at run time
export type EnumMode<V extends readonly string[]> = ValueType & { values: V };

// the options of an "object" or "object[]" checked by a Shape (bodyValue only): the
// result is typed by the shape and holds its declared fields only (each item for an array)
export type ShapeMode<T> = ValueType & { shape: ObjectValidator<T> };

// what getParam reads: the options, and the shape of an "object" (ShapeMode)
export type ParamMode = ValueType & { shape?: ObjectValidator<any> };

// items of an array parameter, unless maxitems says otherwise
const MAX_ITEMS = 100;

// the texts accepted for a time, a number and an integer
const TIME_RE = /^(\d{2}):(\d{2})(?::(\d{2}))?$/;
const FLOAT_RE = /^-?\d+(?:\.\d+)?$/;
const INT_RE = /^-?\d+$/;

// the writings accepted for a boolean
const TRUE_VALUES = new Set<unknown>( [true, "true", "yes", "1", 1] );
const FALSE_VALUES = new Set<unknown>( [false, "false", "no", "0", 0] );

/**
 * The 400 error of a value of the wrong type: names the parameter, never the value.
 */
function badType( name: string, detail = "" ): HttpError {
	return new HttpError( 400, `Bad parameter type for "${name}"${detail}` );
}

/**
 * One named value of from (route params, query string or body), converted and
 * validated according to its type. Throws a 400 HttpError for a missing or bad value,
 * an Error for an unknown type (a programming error, not the client's).
 */
export function getParam( from: unknown, name: string, type: ArgType, mode?: ParamMode ): any {
	// the options: required and not nullable by default
	const opts: ParamMode = { required: true, nullable: false, ...mode };

	// an absent source (body not parsed, for instance) is an empty one, not a server error.
	// so is anything but a plain object: a JSON body sent as an array would otherwise
	// expose its "length" as a parameter (req.query has a null prototype: accepted)
	const source = isPlainObject( from ) ? from : {};

	// throws for a required value absent. own properties only: "constructor" or
	// "toString" are never present
	const isPresent = Object.hasOwn( source, name );
	const isMissing = opts.required && !isPresent;
	if( isMissing ) {
		throw new HttpError( 400, `Expected "${name}" parameter` );
	}

	// returns the default for an absent value
	const val: unknown = isPresent ? source[name] : undefined;
	if( val === undefined ) {
		return opts.default;
	}

	// returns null for a null accepted
	const isAcceptedNull = opts.nullable && val === null;
	if( isAcceptedNull ) {
		return null;
	}

	// an array kind: each item converted. throws for an unknown item kind, or above
	// maxitems. a single value (?a=1) is an array of one
	const isArrayType = type.endsWith( "[]" );
	if( isArrayType ) {
		const itemType = type.slice( 0, -2 ) as ScalarType;
		const isKnownItem = ( ARRAY_ITEMS as readonly string[] ).includes( itemType );
		if( !isKnownItem ) {
			throw new Error( `unknown parameter type ${type}` );
		}

		const items = Array.isArray( val ) ? val : [val];
		const maxItems = opts.maxitems ?? MAX_ITEMS;
		if( items.length > maxItems ) {
			throw new HttpError( 400, `Too many values for "${name}"` );
		}

		return items.map( item => convert( name, itemType, item, opts ) );
	}

	// a single value
	return convert( name, type as ScalarType, val, opts );
}

/**
 * One value of the given kind, converted and validated. Throws a 400 HttpError for a
 * bad value, an Error for an unknown kind or an "enum" without values.
 */
function convert( name: string, type: ScalarType, val: unknown, opts: ParamMode ): unknown {
	switch( type ) {
		// the raw value, unchecked
		case "any": {
			break;
		}

		case "object": {
			// throws for anything but a plain object
			if( !isPlainObject( val ) ) {
				throw badType( name, " (object expected)" );
			}

			// checked by the Shape if any: throws a 400 for a value it refuses (its message
			// names the field, never the value)
			if( opts.shape ) {
				try {
					val = opts.shape.parse( val );
				}
				catch( e ) {
					if( e instanceof ShapeError ) {
						throw new HttpError( 400, `Bad parameter "${name}": ${e.message}` );
					}

					throw e;
				}
			}

			break;
		}

		case "enum": {
			// throws without values: a programming error, not the client's, the route cannot work
			if( !Array.isArray( opts.values ) ) {
				throw new Error( `enum parameter "${name}" without values` );
			}

			// throws for a value not in them
			const isListed = isString( val ) && opts.values.includes( val );
			if( !isListed ) {
				throw badType( name );
			}

			break;
		}

		// lowercase, like Postgres outputs it: the same UUID always compares equal.
		// throws for anything but an UUID
		case "uuid": {
			if( !isUUID( val ) ) {
				throw badType( name );
			}

			val = toUUID( val );
			break;
		}

		case "string": {
			// a number becomes its text; throws for anything else but a string
			if( typeof val === "number" ) {
				val = val + "";
			}
			else if( typeof val !== "string" ) {
				throw badType( name );
			}

			// trimmed if asked
			let str = val as string;
			if( opts.trim ) {
				str = str.trim( );
			}

			// bounded in code points, like the database counts characters: throws when
			// too long, unless truncate
			if( opts.maxlength !== undefined ) {
				const chars = [...str];
				const isTooLong = chars.length > opts.maxlength;
				if( isTooLong ) {
					if( !opts.truncate ) {
						throw new HttpError( 400, `Value too long for "${name}"` );
					}

					str = chars.slice( 0, opts.maxlength ).join( "" );
				}
			}

			val = str;
			break;
		}

		case "number":
		case "integer": {
			// only strings and numbers: an array like [1] would otherwise pass as "1"
			const isScalar = typeof val === "string" || typeof val === "number";
			if( !isScalar ) {
				throw badType( name );
			}

			// throws for a text that is not a number of the kind
			const isInteger = type === "integer";
			const text = String( val );
			const pattern = isInteger ? INT_RE : FLOAT_RE;
			if( !pattern.test( text ) ) {
				throw badType( name );
			}

			// throws for an integer beyond the safe ones, or an infinite number
			const num = isInteger ? parseInt( text, 10 ) : parseFloat( text );
			const isValidNumber = isInteger ? Number.isSafeInteger( num ) : Number.isFinite( num );
			if( !isValidNumber ) {
				throw badType( name );
			}

			// throws out of minval / maxval
			const isTooLow = opts.minval !== undefined && num < opts.minval;
			if( isTooLow ) {
				throw new HttpError( 400, `Value too low for "${name}"` );
			}

			const isTooHigh = opts.maxval !== undefined && num > opts.maxval;
			if( isTooHigh ) {
				throw new HttpError( 400, `Value too high for "${name}"` );
			}

			val = num;
			break;
		}

		// the accepted writings of true and false; throws for any other
		case "boolean": {
			if( TRUE_VALUES.has( val ) ) {
				val = true;
			}
			else if( FALSE_VALUES.has( val ) ) {
				val = false;
			}
			else {
				throw badType( name, " invalid boolean value" );
			}

			break;
		}

		case "date": {
			// a timestamp in milliseconds, or anything Date can read: throws for anything
			// but a string or a number
			const isScalar = typeof val === "string" || typeof val === "number";
			if( !isScalar ) {
				throw badType( name, " invalid date value" );
			}

			// throws for an invalid date
			const text = String( val );
			const isTimestamp = /^\d+$/.test( text );
			const date = isTimestamp ? new Date( Number( text ) ) : new Date( text );
			if( isNaN( date.getTime( ) ) ) {
				throw badType( name, " invalid date value" );
			}

			val = date;
			break;
		}

		// a sql date or date time, in local time unless utc; throws for anything else
		case "sql-date":
		case "sql-datetime": {
			const part = type === "sql-date" ? "date" : "datetime";
			const date = isString( val ) ? parseSqlDate( val, part, !!opts.utc ) : null;
			if( !date ) {
				throw badType( name, " invalid date value" );
			}

			val = date;
			break;
		}

		// HH:MM or HH:MM:SS, kept as text; throws for a bad format or a part out of range
		case "time": {
			const m = typeof val === "string" ? TIME_RE.exec( val ) : null;
			const isValidTime = !!m && groupInt( m, 1 ) <= 23 && groupInt( m, 2 ) <= 59 && groupInt( m, 3 ) <= 59;
			if( !isValidTime ) {
				throw badType( name, " invalid time format" );
			}

			break;
		}

		// refused by default: an unknown kind would let the raw value through
		default: {
			throw new Error( `unknown parameter type ${type}` );
		}
	}

	// last word to the validator: throws if it refuses the converted value
	const isRefused = opts.validator && !opts.validator( val );
	if( isRefused ) {
		throw badType( name );
	}

	return val;
}
