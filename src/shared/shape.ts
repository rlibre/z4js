/**
 *     _____ __
 *    |__   /  / _
 *      /  /  /_| |_
 *     /  /\____   _|
 *    /_____|   |_|
 *
 * @file shape.ts
 * @author Etienne Cochard
 *
 * @copyright (c) 2026 R-libre ingenierie
 *
 * Use of this source code is governed by an MIT-style license
 * that can be found in the LICENSE file or at https://opensource.org/licenses/MIT.
 **/

// No Node or browser dependency in this file: usable on the server and on the client.

import { isPlainObject, parseSqlDate, UUID_RE } from "./tools";
import type { SqlDatePart } from "./tools";

/**
 * A value refused by a validator: the message names the field, never the value.
 */
export class ShapeError extends Error {}

/**
 * Base class of the validators: optional and nullable, then the check of the value.
 */
abstract class BaseValidator {
	private _optional = false;	// the field may be absent
	private _nullable = false;	// the field may be null

	/**
	 * The field may be absent (chainable).
	 */
	optional( ): this {
		this._optional = true;
		return this;
	}

	/**
	 * The field may be null, kept as null (chainable).
	 */
	nullable( ): this {
		this._nullable = true;
		return this;
	}

	/**
	 * True if the field may be absent.
	 */
	isOptional( ) {
		return this._optional;
	}

	/**
	 * True if the field may be null.
	 */
	isNullable( ) {
		return this._nullable;
	}

	/**
	 * The value checked (and converted). Throws a ShapeError on failure, whose message
	 * never includes the received value.
	 */
	abstract validate( name: string, value: unknown ): unknown;
}

// ### Strings ##################################################################

/**
 * Validates a string: length, trim, truncate, format.
 */
class StringValidator extends BaseValidator {
	private _minLen?: number;			// fewest characters (code points)
	private _maxLen?: number;			// most characters (code points)
	private _truncate = false;			// cut to _maxLen instead of refusing
	private _trim = false;				// trimmed before the checks
	private _regex?: RegExp;			// own copy of the format to match, any if absent
	private _formatName = "format";	// name of the format, in the message

	/**
	 * Trims the value before the checks (chainable).
	 */
	trim( ): this {
		this._trim = true;
		return this;
	}

	/**
	 * Rejects anything shorter than min characters (chainable).
	 */
	minLen( min: number ): this {
		this._minLen = min;
		return this;
	}

	/**
	 * Rejects anything longer than max characters, unless truncate (chainable).
	 */
	maxLen( max: number ): this {
		this._maxLen = max;
		return this;
	}

	/**
	 * Only meaningful with maxLen: cuts the value instead of rejecting it (chainable).
	 */
	truncate( ): this {
		this._truncate = true;
		return this;
	}

	/**
	 * The value must be an email address (chainable).
	 */
	email( ): this {
		return this.format( /^[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}$/, "email" );
	}

	/**
	 * The value must be an UUID (chainable).
	 */
	uuid( ): this {
		return this.format( UUID_RE, "uuid" );
	}

	/**
	 * The value must match regex, name says which format in the message. A second call
	 * replaces the first one: a string has a single format (chainable).
	 */
	format( regex: RegExp, name = "format" ): this {
		// a copy, same source and flags: test( ) moves the lastIndex of a global or sticky
		// regex, which must not change the regex of the caller (see validate)
		this._regex = new RegExp( regex );
		this._formatName = name;
		return this;
	}

	/**
	 * The string checked, trimmed and truncated as asked. Throws a ShapeError for
	 * anything but a string, a bad format or a bad length.
	 */
	validate( name: string, value: unknown ): string {
		// throws for anything but a string
		if( typeof value !== "string" ) {
			throw new ShapeError( `"${name}": string expected` );
		}

		// trimmed if asked
		let str = this._trim ? value.trim( ) : value;

		// the format is tested before any truncation, always from the start of the
		// string: a global or sticky regex keeps in lastIndex where the last test ended.
		// throws if it does not match
		if( this._regex ) {
			this._regex.lastIndex = 0;
		}

		const isBadFormat = this._regex && !this._regex.test( str );
		if( isBadFormat ) {
			throw new ShapeError( `"${name}": bad ${this._formatName}` );
		}

		// count code points (like Postgres counts characters), not UTF-16 units
		const chars = [...str];

		// throws when too short
		const isTooShort = this._minLen !== undefined && chars.length < this._minLen;
		if( isTooShort ) {
			throw new ShapeError( `"${name}": too short (min ${this._minLen})` );
		}

		// throws when too long, unless truncate
		const isTooLong = this._maxLen !== undefined && chars.length > this._maxLen;
		if( isTooLong ) {
			if( !this._truncate ) {
				throw new ShapeError( `"${name}": too long (max ${this._maxLen})` );
			}

			str = chars.slice( 0, this._maxLen ).join( "" );
		}

		return str;
	}
}

// ### Numbers ##################################################################

/**
 * Validates a number: finite, integer, bounds, not zero.
 */
class NumberValidator extends BaseValidator {
	private _min?: number;			// lowest value accepted
	private _max?: number;			// highest value accepted
	private _integer = false;		// integers only
	private _notZero = false;		// 0 refused

	/**
	 * Rejects anything out of min..max (chainable).
	 */
	minMax( min: number, max: number ): this {
		this._min = min;
		this._max = max;
		return this;
	}

	/**
	 * Rejects anything but an integer (chainable).
	 */
	integer( ): this {
		this._integer = true;
		return this;
	}

	/**
	 * Rejects 0 (chainable).
	 */
	notZero( ): this {
		this._notZero = true;
		return this;
	}

	/**
	 * The number checked. Throws a ShapeError for anything but a finite number, or a
	 * number refused by the options.
	 */
	validate( name: string, value: unknown ): number {
		// throws for anything but a number; Number.isFinite rejects NaN and +/-Infinity
		const isNumber = typeof value === "number" && Number.isFinite( value );
		if( !isNumber ) {
			throw new ShapeError( `"${name}": number expected` );
		}

		// throws for a decimal number when an integer is expected
		const isNotInteger = this._integer && !Number.isInteger( value );
		if( isNotInteger ) {
			throw new ShapeError( `"${name}": integer expected` );
		}

		// throws out of the bounds
		const isTooLow = this._min !== undefined && value < this._min;
		if( isTooLow ) {
			throw new ShapeError( `"${name}": too low (min ${this._min})` );
		}

		const isTooHigh = this._max !== undefined && value > this._max;
		if( isTooHigh ) {
			throw new ShapeError( `"${name}": too high (max ${this._max})` );
		}

		// throws for 0 when refused
		const isRefusedZero = this._notZero && value === 0;
		if( isRefusedZero ) {
			throw new ShapeError( `"${name}": cannot be zero` );
		}

		return value;
	}
}

// ### Booleans #################################################################

/**
 * Validates a boolean, strictly: only real booleans are accepted.
 */
class BoolValidator extends BaseValidator {
	/**
	 * The boolean. Throws a ShapeError for anything else.
	 */
	validate( name: string, value: unknown ): boolean {
		if( typeof value !== "boolean" ) {
			throw new ShapeError( `"${name}": boolean expected` );
		}

		return value;
	}
}

// ### Enums ####################################################################

/**
 * Validates a value from a fixed list.
 */
class EnumValidator extends BaseValidator {
	private _values: readonly string[];	// the accepted values (a copy)

	/**
	 * Accepts the given values only (copied).
	 */
	constructor( values: readonly string[] ) {
		super( );
		this._values = [...values];
	}

	/**
	 * The value. Throws a ShapeError for a value not in the list, never echoed back.
	 */
	validate( name: string, value: unknown ): string {
		const isListed = typeof value === "string" && this._values.includes( value );
		if( !isListed ) {
			throw new ShapeError( `"${name}": unknown value` );
		}

		return value;
	}
}

// ### Dates ####################################################################

// the formats of a date
export type DateFormat = "sql-date" | "sql-datetime" | "iso";

// what the text of each format must hold
const DATE_PARTS: Record<DateFormat, SqlDatePart> = { "sql-date": "date", "sql-datetime": "datetime", "iso": "any" };

/**
 * Validates a date text. Always in UTC, so the result is the same in a browser and on
 * the server.
 */
class DateValidator extends BaseValidator {
	/**
	 * Accepts the dates written in the given format.
	 */
	constructor( private _format: DateFormat ) {
		super( );
	}

	/**
	 * The date. Throws a ShapeError for anything but a string, a bad format or a date
	 * that does not exist.
	 */
	validate( name: string, value: unknown ): Date {
		// throws for anything but a string
		if( typeof value !== "string" ) {
			throw new ShapeError( `"${name}": date expected` );
		}

		// throws for a bad format or a date that does not exist
		const date = parseSqlDate( value, DATE_PARTS[this._format], true );
		if( !date ) {
			throw new ShapeError( `"${name}": bad date format` );
		}

		return date;
	}
}

// ### Objects ##################################################################

// the table must describe every key of T, so a forgotten or misspelled field fails to compile
type Fields<T> = { [K in keyof T]-?: BaseValidator };

/**
 * Validates an object field by field: only the declared fields are kept.
 */
export class ObjectValidator<T = any> extends BaseValidator {
	/**
	 * Checks the fields with their validators.
	 */
	constructor( private _fields: Fields<T> ) {
		super( );
	}

	/**
	 * The object checked field by field, with its declared fields only. partial: every
	 * field may be absent (PATCH). Throws a ShapeError for anything but a plain object,
	 * a required field missing, a null refused or a value refused by its validator.
	 */
	parse( data: unknown ): T;
	parse( data: unknown, partial: true ): Partial<T>;
	parse( data: unknown, partial = false ): any {
		// throws for anything but a plain object
		if( !isPlainObject( data ) ) {
			throw new ShapeError( "object expected" );
		}

		// the declared fields, one by one
		const result: Record<string, unknown> = {};

		for( const key of Object.keys( this._fields ) ) {
			const validator = ( this._fields as Record<string, BaseValidator> )[key];

			// own properties only, so "constructor" or "toString" never count as present
			const present = Object.hasOwn( data, key );
			const value = present ? data[key] : undefined;

			// an absent field is left out; throws if it is required
			if( value === undefined ) {
				const isRequired = !partial && !validator.isOptional( );
				if( isRequired ) {
					throw new ShapeError( `"${key}": required` );
				}

				continue;
			}

			// null is kept as null (PATCH: "absent" means untouched, "null" means clear);
			// throws if the field cannot be null
			if( value === null ) {
				if( !validator.isNullable( ) ) {
					throw new ShapeError( `"${key}": cannot be null` );
				}

				result[key] = null;
				continue;
			}

			// any other value: checked by its validator, which throws if it refuses it
			result[key] = validator.validate( key, value );
		}

		return result;
	}

	/**
	 * Each item of the array checked by parse. Throws a ShapeError for anything but an
	 * array, or for the first item refused.
	 */
	parseArray( data: unknown ): T[] {
		if( !Array.isArray( data ) ) {
			throw new ShapeError( "array expected" );
		}

		return data.map( line => this.parse( line ) );
	}

	/**
	 * The object checked by parse, as a field of another object.
	 */
	validate( _name: string, value: unknown ) {
		return this.parse( value );
	}
}

// ### Entry point ##############################################################

/**
 * The entry point of the validators: Shape.string( ), Shape.object( { ... } )...
 */
export class Shape {
	/**
	 * A string validator.
	 */
	static string( ) {
		return new StringValidator( );
	}

	/**
	 * A string validator for an email address.
	 */
	static email( ) {
		return new StringValidator( ).email( );
	}

	/**
	 * A string validator for an UUID.
	 */
	static uuid( ) {
		return new StringValidator( ).uuid( );
	}

	/**
	 * A number validator.
	 */
	static number( ) {
		return new NumberValidator( );
	}

	/**
	 * A strict boolean validator.
	 */
	static boolean( ) {
		return new BoolValidator( );
	}

	/**
	 * A validator of a value from the given list.
	 */
	static enum( ...values: string[] ) {
		return new EnumValidator( values );
	}

	/**
	 * A validator of a date text in the given format, read in UTC.
	 */
	static date( format: DateFormat ) {
		return new DateValidator( format );
	}

	/**
	 * A validator of an object, field by field.
	 */
	static object<T = any>( fields: Fields<T> ) {
		return new ObjectValidator<T>( fields );
	}
}
