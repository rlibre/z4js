// Dates: week number (calendar days, local or UTC), formatIntlDate in UTC, dates of
// the years 1 to 99, dates that do not exist. Each test runs in several time zones,
// changed through process.env.TZ, which Node reads again at each change.

import assert from "node:assert/strict";
import { after, describe, it } from "node:test";
import { checkedDate, date_calc_weeknum, formatIntlDate, parseSqlDate, Shape } from "../src/index";

// time zones with a change of time in both hemispheres, and none
const ZONES = ["Europe/Paris", "America/New_York", "Australia/Sydney", "UTC"];

// hours of a day checked: midnight, the hour of the changes, noon, the last one
const HOURS = [0, 1, 2, 3, 12, 23];

const initialZone = process.env.TZ;
after( ( ) => {
	process.env.TZ = initialZone;
} );

/**
 * Runs fn in each time zone of ZONES, the zone named in the messages.
 */
function inEachZone( fn: ( zone: string ) => void ) {
	for( const zone of ZONES ) {
		process.env.TZ = zone;
		fn( zone );
	}
}

describe( "week number", ( ) => {
	// [year, month, day, week]: weeks start on Sunday, week 1 holds January 1st
	const DAYS = [
		[2026, 1, 1, 1],	// Thursday
		[2026, 1, 3, 1],	// Saturday
		[2026, 1, 4, 2],	// Sunday
		[2026, 3, 28, 13],	// Saturday before the change of time in Europe
		[2026, 3, 29, 14],	// Sunday of the change to summer time in Europe
		[2026, 7, 4, 27],	// Saturday
		[2026, 7, 5, 28],	// Sunday
		[2026, 10, 24, 43],	// Saturday before the change of time in Europe
		[2026, 10, 25, 44],	// Sunday of the change to winter time in Europe
		[2026, 12, 31, 53],	// last day
		[2028, 1, 1, 1],	// leap year starting on Saturday
		[2028, 1, 2, 2],
		[2028, 2, 29, 10],
		[2028, 12, 31, 54],	// last day: the week 54 exists
	];

	it( "is the same at every hour of a day, in local time", ( ) => {
		inEachZone( zone => {
			for( const [y, m, d, week] of DAYS ) {
				for( const h of HOURS ) {
					// skipped: an hour that does not exist moved the date to another day
					const date = new Date( y, m - 1, d, h );
					const isSameDay = date.getDate( ) === d;
					if( !isSameDay ) {
						continue;
					}

					assert.equal( date_calc_weeknum( date ), week, `${zone} ${y}-${m}-${d} ${h}h` );
				}
			}
		} );
	} );

	it( "in UTC, does not depend on the time zone of the machine", ( ) => {
		inEachZone( zone => {
			for( const [y, m, d, week] of DAYS ) {
				for( const h of HOURS ) {
					const date = new Date( Date.UTC( y, m - 1, d, h ) );
					assert.equal( date_calc_weeknum( date, true ), week, `${zone} ${y}-${m}-${d} ${h}h UTC` );
				}
			}
		} );
	} );
} );

describe( "formatIntlDate", ( ) => {
	it( "in UTC, gives the same text in every time zone, week included", ( ) => {
		inEachZone( zone => {
			const text = ( iso: string ) => formatIntlDate( new Date( iso ), "Y-M-D H:I:S.L w W", true );
			assert.equal( text( "2026-01-02T23:30:00.250Z" ), "2026-01-02 23:30:00.250 1 01", zone );
			assert.equal( text( "2026-12-31T23:59:59.999Z" ), "2026-12-31 23:59:59.999 53 53", zone );
			assert.equal( text( "2027-01-03T00:00:00.000Z" ), "2027-01-03 00:00:00.000 2 02", zone );
		} );
	} );

	it( "in local time, takes the week of the local day", ( ) => {
		process.env.TZ = "Europe/Paris";

		// 23:30 UTC on December 31st is already January 1st in Paris
		const date = new Date( "2026-12-31T23:30:00Z" );
		assert.equal( formatIntlDate( date, "Y-M-D W" ), "2027-01-01 01" );
		assert.equal( formatIntlDate( date, "Y-M-D W", true ), "2026-12-31 53" );
	} );
} );

describe( "dates of the years 1 to 9999", ( ) => {
	// [text, exists]
	const DATES: [string, boolean][] = [
		["0000-01-01", false],	// no year 0
		["0001-01-01", true],
		["0004-02-29", true],	// leap year
		["0099-02-28", true],
		["0100-01-01", true],
		["0100-02-29", false],	// not leap: a century not divisible by 400
		["1900-02-29", false],
		["2000-02-29", true],
		["2026-02-29", false],
		["9999-12-31", true],
	];

	it( "parseSqlDate keeps the year, in UTC and in local time, and refuses a date that does not exist", ( ) => {
		inEachZone( zone => {
			for( const [text, exists] of DATES ) {
				const utc = parseSqlDate( text, "date", true );
				const local = parseSqlDate( text, "date", false );
				if( !exists ) {
					assert.equal( utc, null, `${zone} ${text} UTC` );
					assert.equal( local, null, `${zone} ${text} local` );
					continue;
				}

				assert.equal( utc?.toISOString( ).slice( 0, 10 ), text, `${zone} ${text} UTC` );
				assert.equal( local && formatIntlDate( local, "Y-M-D" ), text, `${zone} ${text} local` );
			}
		} );
	} );

	it( "Shape.date accepts the same dates", ( ) => {
		const validator = Shape.date( "sql-date" );
		for( const [text, exists] of DATES ) {
			if( exists ) {
				assert.equal( validator.validate( "d", text ).toISOString( ).slice( 0, 10 ), text );
			}
			else {
				assert.throws( ( ) => validator.validate( "d", text ), /bad date/ );
			}
		}
	} );

	it( "checkedDate keeps the time of the years 1 to 99", ( ) => {
		inEachZone( zone => {
			const utc = checkedDate( true, 99, 12, 31, 23, 59, 58, 500 );
			assert.equal( utc.toISOString( ), "0099-12-31T23:59:58.500Z", zone );

			const local = checkedDate( false, 1, 1, 1, 12, 30 );
			assert.equal( formatIntlDate( local, "Y-M-D H:I" ), "0001-01-01 12:30", zone );
		} );
	} );

	it( "refuses a local time that does not exist (change to summer time)", ( ) => {
		process.env.TZ = "Europe/Paris";
		assert.equal( checkedDate( false, 2026, 3, 29, 2, 30 ), null );
		assert.notEqual( checkedDate( false, 2026, 3, 29, 3, 30 ), null );
	} );
} );
