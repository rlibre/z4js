/**
 *     _____ __
 *    |__   /  / _
 *      /  /  /_| |_
 *     /  /\____   _|
 *    /_____|   |_|
 *
 * @file tools.ts
 * @author Etienne Cochard
 *
 * @copyright (c) 2026 R-libre ingenierie
 *
 * Use of this source code is governed by an MIT-style license
 * that can be found in the LICENSE file or at https://opensource.org/licenses/MIT.
 **/

// Tools with no Node or browser dependency: usable on the server and on the client.
// src/tools.ts re-exports them, so z4js code imports everything from one place.

/**
 * True for an object literal or Object.create( null ): not an array, a Date, a Map, a
 * class instance...
 */
export function isPlainObject( v: unknown ): v is Record<string, any> {
	// anything but an object: false
	if( !v || typeof v !== "object" ) {
		return false;
	}

	// a plain object has the prototype of a literal, or none
	const proto = Object.getPrototypeOf( v );
	return proto === Object.prototype || !proto;
}

/**
 * The integer captured by group i of a regex match, 0 if the group did not match.
 */
export function groupInt( m: RegExpExecArray, i: number ): number {
	return m[i] === undefined ? 0 : parseInt( m[i], 10 );
}

/**
 * The date of the parts, in UTC or in local time, out of range parts moved as Date
 * does (31/02 -> 03/03). Unlike new Date( y, ... ) and Date.UTC( y, ... ), the years
 * 0 to 99 stay themselves (Date reads them as 1900 to 1999). month: 1 to 12.
 */
export function dateOf( utc: boolean, y: number, mo: number, d: number, h = 0, mi = 0, s = 0, ms = 0 ): Date {
	// the setters take the year as it is
	const date = new Date( 0 );
	if( utc ) {
		date.setUTCFullYear( y, mo - 1, d );
		date.setUTCHours( h, mi, s, ms );
	}
	else {
		date.setFullYear( y, mo - 1, d );
		date.setHours( h, mi, s, ms );
	}

	return date;
}

/**
 * The date built from its parts, null if it does not exist: Date silently moves out of
 * range values (31/02 -> 03/03, 25:00 -> next day), so the date must read back
 * unchanged. The year 0 does not exist either: Postgres has none, and 0000-00-00 is the
 * zero date of MySQL. month: 1 to 12.
 */
export function checkedDate( utc: boolean, y: number, mo: number, d: number, h = 0, mi = 0, s = 0, ms = 0 ): Date {
	// returns null for a year before 1
	if( y < 1 ) {
		return null;
	}

	// the date of the parts, in UTC or in local time
	const date = dateOf( utc, y, mo, d, h, mi, s, ms );

	// read back the same way
	let isSame: boolean;
	if( utc ) {
		const isSameDay = date.getUTCFullYear( ) === y && date.getUTCMonth( ) === mo - 1 && date.getUTCDate( ) === d;
		const isSameTime = date.getUTCHours( ) === h && date.getUTCMinutes( ) === mi && date.getUTCSeconds( ) === s;
		isSame = isSameDay && isSameTime;
	}
	else {
		const isSameDay = date.getFullYear( ) === y && date.getMonth( ) === mo - 1 && date.getDate( ) === d;
		const isSameTime = date.getHours( ) === h && date.getMinutes( ) === mi && date.getSeconds( ) === s;
		isSame = isSameDay && isSameTime;
	}

	// returns null when Date moved a part
	return isSame ? date : null;
}

// "YYYY-MM-DD" or "YYYY/MM/DD" (one separator, typed by hand or not), then for a
// date time: "T" or a space, "HH:MM:SS", 1 to 3 digits of milliseconds, a final "Z"
const SQL_DATE_RE = /^(\d{4})([-/])(\d{2})\2(\d{2})(?:[T ](\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,3}))?(Z)?)?$/;

// what the text must hold: a date, a date and a time, or either
export type SqlDatePart = "date" | "datetime" | "any";

/**
 * Reads a sql / iso date, null if the format is wrong or the date does not exist. A
 * final "Z" always means UTC; without it, utc chooses between UTC and local time.
 * Offsets ("+02:00") are not accepted.
 */
export function parseSqlDate( text: string, part: SqlDatePart, utc: boolean ): Date {
	// returns null for a wrong format
	const m = SQL_DATE_RE.exec( text );
	if( !m ) {
		return null;
	}

	// returns null for a time not expected, or a time expected and missing
	const hasTime = m[5] !== undefined;
	const isTimeUnexpected = part === "date" && hasTime;
	const isTimeMissing = part === "datetime" && !hasTime;
	if( isTimeUnexpected || isTimeMissing ) {
		return null;
	}

	// the milliseconds, written with 1 to 3 digits: ".5" is 500 ms
	const ms = m[8] ? parseInt( m[8].padEnd( 3, "0" ), 10 ) : 0;

	// the date of the parts, null if it does not exist
	const isUtc = utc || m[9] === "Z";
	return checkedDate( isUtc, groupInt( m, 1 ), groupInt( m, 3 ), groupInt( m, 4 ),
		groupInt( m, 5 ), groupInt( m, 6 ), groupInt( m, 7 ), ms );
}

// ### UUID #####################################################################

// a string checked as an UUID: a plain string is refused where an UUID is expected,
// it must go through toUUID (or paramValue "uuid"). no cost at run time
export type UUID = string & { readonly __brand: "uuid" };

// the format of an UUID, any case
export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Format check only: an uppercase UUID passes, but is not normalized (see toUUID).
 */
export function isUUID( v: unknown ): v is UUID {
	return typeof v === "string" && UUID_RE.test( v );
}

/**
 * The UUID in lowercase, as Postgres outputs it: two writings of the same UUID then
 * compare equal (===, Map keys, SQLite text). Throws a TypeError if v is not an UUID
 * (the message never contains the value).
 */
export function toUUID( v: unknown ): UUID {
	// throws for anything but an UUID
	if( !isUUID( v ) ) {
		throw new TypeError( "invalid UUID" );
	}

	return v.toLowerCase( ) as UUID;
}
