/**
 *     _____ __
 *    |__   /  / _
 *      /  /  /_| |_
 *     /  /\____   _|
 *    /_____|   |_|
 *
 * @file mysql/values.ts
 * @author Etienne Cochard
 *
 * @copyright (c) 2026 R-libre ingenierie
 *
 * Use of this source code is governed by an MIT-style license
 * that can be found in the LICENSE file or at https://opensource.org/licenses/MIT.
 **/

// The values of the binary protocol of MySQL (prepared statements), by the rules of
// z4js:
// - written: string, number (a float or a safe integer), safe bigint, boolean, bytes,
//   a valid Date, null; a plain object or an array as JSON text; anything else refused
// - read: integers as numbers (refused beyond Number.MAX_SAFE_INTEGER), DECIMAL and TIME
//   as strings, dates as Date (a zero date such as 0000-00-00 as null), JSON columns
//   parsed (MySQL JSON type, MariaDB extended format "json"), TINYINT(1) as boolean
//   (option tinyIntBoolean), binary columns as Buffer, text as UTF-8 strings
//
// Dates: the session is in UTC, so TIMESTAMP columns arrive in UTC, and DATE columns are
// read at midnight UTC, as every date of z4js. DATETIME columns have no zone: they are
// read in the zone of the option datetimeZone ("UTC" by default), converted here with
// Intl as the Date constructor does for the local zone: a local time that exists twice
// (autumn change) takes the first one, one that does not exist (spring) moves forward.
//
// A Date parameter is written in datetimeZone, whatever the column it goes to, as mysql2
// does: the server does not say it (MySQL announces DATETIME for a TIMESTAMP, MariaDB no
// type at all). With the default "UTC", DATE, DATETIME and TIMESTAMP are all right. With
// another zone, only DATETIME is: a TIMESTAMP would store the instant moved by the
// offset, and a DATE may get the day before (zones west of UTC). With another zone,
// those columns are written as text: "YYYY-MM-DD" for a DATE, "YYYY-MM-DD HH:MM:SS.mmm"
// in UTC for a TIMESTAMP.

import { dateOf } from "../shared/tools";
import { isDate, isIntNumber, isNumber, isPlainObject } from "../tools";
import { PacketReader, PacketWriter, safeNumber } from "./packets";

// the column types of the protocol
export const TYPE = {
	DECIMAL: 0x00, TINY: 0x01, SHORT: 0x02, LONG: 0x03, FLOAT: 0x04, DOUBLE: 0x05, NULL: 0x06,
	TIMESTAMP: 0x07, LONGLONG: 0x08, INT24: 0x09, DATE: 0x0a, TIME: 0x0b, DATETIME: 0x0c,
	YEAR: 0x0d, NEWDATE: 0x0e, VARCHAR: 0x0f, BIT: 0x10, JSON: 0xf5, NEWDECIMAL: 0xf6,
	ENUM: 0xf7, SET: 0xf8, TINY_BLOB: 0xf9, MEDIUM_BLOB: 0xfa, LONG_BLOB: 0xfb, BLOB: 0xfc,
	VAR_STRING: 0xfd, STRING: 0xfe, GEOMETRY: 0xff,
} as const;

// a flag of a column: its integer is unsigned
const UNSIGNED_FLAG = 0x20;

// the character set of a binary column (blob, binary, varbinary...)
const BINARY_CHARSET = 63;

const MAX_SAFE_BIGINT = BigInt( Number.MAX_SAFE_INTEGER );
const MIN_SAFE_BIGINT = BigInt( Number.MIN_SAFE_INTEGER );

/**
 * A column of a result, from its definition.
 */
export interface Column {
	name: string;		// its name in the result
	type: number;		// TYPE
	flags: number;		// UNSIGNED_FLAG...
	charset: number;	// BINARY_CHARSET for bytes
	length: number;		// display length (1 for TINYINT(1))
	format: string;		// MariaDB extended format of a text column ("json"), null otherwise
}

/**
 * How the values are read and written.
 */
export interface ValueOptions {
	zone: string;				// of the DATETIME columns, "UTC" by default
	tinyIntBoolean: boolean;	// TINYINT(1) read as a boolean
}

// ### Writing ##################################################################

/**
 * The value as the driver binds it, or throws a TypeError. The error never contains
 * the value, only its position (pos, from 1) and kind.
 */
export function toMysql( v: unknown, pos: number ): unknown {
	switch( typeof v ) {
		case "string":
		case "boolean": {
			return v;
		}
		case "number": {
			// a float, or an integer that converts back exactly; otherwise refused below
			const isSafe = isNumber( v ) && ( !Number.isInteger( v ) || isIntNumber( v ) );
			if( isSafe ) {
				return v;
			}

			break;
		}
		case "bigint": {
			// a safe integer; otherwise refused below
			const isSafe = v >= MIN_SAFE_BIGINT && v <= MAX_SAFE_BIGINT;
			if( isSafe ) {
				return v;
			}

			break;
		}
		case "object": {
			// null, bytes, a valid date, JSON for a list or a plain object; anything else
			// is refused below
			if( !v ) {
				return null;
			}

			if( v instanceof Uint8Array || isDate( v ) ) {
				return v;
			}

			const isJson = !( v instanceof Date ) && ( Array.isArray( v ) || isPlainObject( v ) );
			if( isJson ) {
				return JSON.stringify( v );
			}

			break;
		}
	}

	// every other value: throws
	throw new TypeError( `mysql: parameter ${pos}: unsupported value (${describe( v )})` );
}

/**
 * The kind of a refused value, for the error message (never the value itself).
 */
function describe( v: unknown ): string {
	const isNumeric = typeof v === "number" || typeof v === "bigint";
	if( isNumeric ) {
		return `${typeof v} out of range`;
	}

	if( v instanceof Date ) {
		return "invalid date";
	}

	if( typeof v === "object" ) {
		return v?.constructor?.name ?? "object";
	}

	return typeof v;
}

/**
 * Writes the parameters of COM_STMT_EXECUTE: the NULL bitmap, the types, then the
 * values (converted by toMysql).
 */
export function writeParams( w: PacketWriter, params: readonly unknown[], zone: string ): void {
	// the NULL bitmap
	const bitmap = Buffer.alloc( Math.floor( ( params.length + 7 ) / 8 ) );
	params.forEach( ( p, i ) => {
		if( p === null ) {
			bitmap[i >> 3] |= 1 << ( i & 7 );
		}
	} );

	w.bytes( bitmap ).u8( 1 );

	// the types (2 bytes each), then the values that are not NULL
	const values = new PacketWriter( );
	for( const p of params ) {
		w.u8( writeValue( values, p, zone ) ).u8( 0 );
	}

	w.bytes( values.toBuffer( ) );
}

/**
 * Writes one value; returns its type.
 */
function writeValue( w: PacketWriter, p: unknown, zone: string ): number {
	switch( typeof p ) {
		case "string": {
			w.lenencBytes( Buffer.from( p, "utf-8" ) );
			return TYPE.VAR_STRING;
		}
		case "boolean": {
			w.u8( p ? 1 : 0 );
			return TYPE.TINY;
		}
		case "bigint": {
			w.i64( p );
			return TYPE.LONGLONG;
		}
		case "number": {
			// an integer as such, a float as a double
			if( Number.isInteger( p ) ) {
				w.i64( BigInt( p ) );
				return TYPE.LONGLONG;
			}

			w.double( p );
			return TYPE.DOUBLE;
		}
	}

	// null: in the bitmap only
	if( p === null ) {
		return TYPE.NULL;
	}

	// a date: the 11 bytes form, in the zone of DATETIME
	if( p instanceof Date ) {
		const f = fieldsInZone( p.getTime( ), zone );
		w.u8( 11 ).u16( f.year ).u8( f.month ).u8( f.day ).u8( f.hour ).u8( f.minute ).u8( f.second ).u32( f.ms * 1000 );
		return TYPE.DATETIME;
	}

	// bytes
	w.lenencBytes( p as Uint8Array );
	return TYPE.BLOB;
}

// ### Reading ##################################################################

/**
 * Reads one value of a binary row, as the column says.
 */
export function readValue( r: PacketReader, c: Column, options: ValueOptions ): unknown {
	const unsigned = ( c.flags & UNSIGNED_FLAG ) !== 0;

	switch( c.type ) {
		case TYPE.TINY: {
			return readTiny( r, c, unsigned, options );
		}
		case TYPE.SHORT:
		case TYPE.YEAR: {
			const b = r.bytes( 2 );
			const isUnsigned = unsigned || c.type === TYPE.YEAR;
			return isUnsigned ? b.readUInt16LE( 0 ) : b.readInt16LE( 0 );
		}
		case TYPE.LONG:
		case TYPE.INT24: {
			const b = r.bytes( 4 );
			return unsigned ? b.readUInt32LE( 0 ) : b.readInt32LE( 0 );
		}
		case TYPE.LONGLONG: {
			return safeNumber( r.u64( !unsigned ) );
		}
		case TYPE.FLOAT: {
			return r.bytes( 4 ).readFloatLE( 0 );
		}
		case TYPE.DOUBLE: {
			return r.bytes( 8 ).readDoubleLE( 0 );
		}
		case TYPE.DECIMAL:
		case TYPE.NEWDECIMAL: {
			return r.lenencString( );
		}
		case TYPE.DATE:
		case TYPE.NEWDATE: {
			return readDate( r, "UTC" );
		}
		case TYPE.TIMESTAMP: {
			return readDate( r, "UTC" );
		}
		case TYPE.DATETIME: {
			return readDate( r, options.zone );
		}
		case TYPE.TIME: {
			return readTime( r );
		}
		case TYPE.JSON: {
			return JSON.parse( r.lenencString( ) );
		}
	}

	// every other type: bytes, as text unless binary
	const bytes = r.lenencBytes( );
	if( c.format === "json" ) {
		return JSON.parse( bytes.toString( "utf-8" ) );
	}

	const isBinary = c.charset === BINARY_CHARSET || c.type === TYPE.BIT || c.type === TYPE.GEOMETRY;
	return isBinary ? Buffer.from( bytes ) : bytes.toString( "utf-8" );
}

/**
 * A TINYINT: a boolean for TINYINT(1) with tinyIntBoolean, a number otherwise.
 */
function readTiny( r: PacketReader, c: Column, unsigned: boolean, options: ValueOptions ): number | boolean {
	// the byte, signed or not
	const byte = r.bytes( 1 );
	const v = unsigned ? byte.readUInt8( 0 ) : byte.readInt8( 0 );

	const isBoolean = options.tinyIntBoolean && c.length === 1;
	return isBoolean ? v !== 0 : v;
}

/**
 * A DATE, DATETIME or TIMESTAMP: 0, 4, 7 or 11 bytes after a length. A zero date (a
 * zero year, month or day) is null.
 */
function readDate( r: PacketReader, zone: string ): Date {
	// the parts present, the others zero
	const length = r.u8( );
	const f = { year: 0, month: 0, day: 0, hour: 0, minute: 0, second: 0, ms: 0 };

	if( length >= 4 ) {
		f.year = r.u16( );
		f.month = r.u8( );
		f.day = r.u8( );
	}

	if( length >= 7 ) {
		f.hour = r.u8( );
		f.minute = r.u8( );
		f.second = r.u8( );
	}

	if( length >= 11 ) {
		f.ms = Math.floor( r.u32( ) / 1000 );
	}

	// returns null for a zero date, even partly zero (2024-00-00)
	const isZero = f.year === 0 || f.month === 0 || f.day === 0;
	if( isZero ) {
		return null;
	}

	return dateInZone( f, zone );
}

/**
 * A TIME as a string, sign included ("-12:30:00", "838:59:59.5"): a duration as much as
 * a time of day.
 */
function readTime( r: PacketReader ): string {
	// 0, 8 or 12 bytes after a length
	const length = r.u8( );
	if( length === 0 ) {
		return "00:00:00";
	}

	const negative = r.u8( ) === 1;
	const days = r.u32( );
	const hours = days * 24 + r.u8( );
	const minutes = r.u8( );
	const seconds = r.u8( );
	const micro = length >= 12 ? r.u32( ) : 0;

	// [-]HH:MM:SS[.ffffff], the fraction without its trailing zeros
	const two = ( n: number ) => String( n ).padStart( 2, "0" );
	const fraction = micro ? "." + String( micro ).padStart( 6, "0" ).replace( /0+$/, "" ) : "";
	const sign = negative ? "-" : "";
	return `${sign}${two( hours )}:${two( minutes )}:${two( seconds )}${fraction}`;
}

// ### Zones ####################################################################

// the parts of a date in a zone
interface DateFields {
	year: number;	// full year
	month: number;	// 1 to 12
	day: number;	// 1 to 31
	hour: number;	// 0 to 23
	minute: number;
	second: number;
	ms: number;		// 0 to 999
}

// one formatter per zone, made once: a few zones per process (the option of each
// connection), and Intl.DateTimeFormat is slow to build
const formatters = new Map<string, Intl.DateTimeFormat>( );

/**
 * Throws a RangeError for a zone that Intl does not know.
 */
export function checkZone( zone: string ): void {
	formatterOf( zone );
}

/**
 * The formatter of the zone, made at its first use.
 */
function formatterOf( zone: string ): Intl.DateTimeFormat {
	let formatter = formatters.get( zone );
	if( !formatter ) {
		formatter = new Intl.DateTimeFormat( "en-US", {
			timeZone: zone, hourCycle: "h23",
			year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric", second: "numeric",
		} );
		formatters.set( zone, formatter );
	}

	return formatter;
}

/**
 * The parts of the instant ms in the zone.
 */
function fieldsInZone( ms: number, zone: string ): DateFields {
	const date = new Date( ms );

	// UTC: no conversion
	if( zone === "UTC" ) {
		return {
			year: date.getUTCFullYear( ), month: date.getUTCMonth( ) + 1, day: date.getUTCDate( ),
			hour: date.getUTCHours( ), minute: date.getUTCMinutes( ), second: date.getUTCSeconds( ), ms: date.getUTCMilliseconds( ),
		};
	}

	// another zone: the parts given by Intl
	const parts: Record<string, number> = {};
	for( const p of formatterOf( zone ).formatToParts( date ) ) {
		parts[p.type] = Number( p.value );
	}

	return { year: parts.year, month: parts.month, day: parts.day, hour: parts.hour, minute: parts.minute, second: parts.second, ms: date.getUTCMilliseconds( ) };
}

/**
 * The instant of the fields read as UTC (years 1 to 99 included), ms.
 */
function utcOf( f: DateFields ): number {
	return dateOf( true, f.year, f.month, f.day, f.hour, f.minute, f.second, f.ms ).getTime( );
}

/**
 * The instant whose local time in the zone is f, as the Date constructor does for the
 * local zone: a local time that exists twice takes the first one; one that does not
 * exist (spring change) is read with the offset before, so it moves forward.
 */
function dateInZone( f: DateFields, zone: string ): Date {
	const asUtc = utcOf( f );

	// UTC: no conversion
	if( zone === "UTC" ) {
		return new Date( asUtc );
	}

	// the offsets a day before and a day after: the instant is one of the two candidates
	const offsetOf = ( ms: number ) => utcOf( fieldsInZone( ms, zone ) ) - ms;
	const withOffsetBefore = asUtc - offsetOf( asUtc - 86_400_000 );
	const withOffsetAfter = asUtc - offsetOf( asUtc + 86_400_000 );

	// the same offset on both sides, the usual case: no change of time near f
	if( withOffsetBefore === withOffsetAfter ) {
		return new Date( withOffsetBefore );
	}

	// the candidate whose local time is f, the one with the offset before first: when
	// the local time exists twice (the offset goes down), it is the earlier instant.
	// none (spring gap): the one with the offset before
	const matches = ( ms: number ) => {
		const g = fieldsInZone( ms, zone );
		return g.year === f.year && g.month === f.month && g.day === f.day && g.hour === f.hour && g.minute === f.minute && g.second === f.second;
	};

	const isAfter = !matches( withOffsetBefore ) && matches( withOffsetAfter );
	return new Date( isAfter ? withOffsetAfter : withOffsetBefore );
}
