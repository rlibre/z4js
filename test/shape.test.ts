// The validators of Shape: the format of a string, whatever the flags of its regex.

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { Shape } from "../src/index";

/**
 * The results of validating each value in turn: the value, or "refused".
 */
function results( validator: { validate( name: string, value: unknown ): unknown }, values: string[] ): unknown[] {
	return values.map( v => {
		try {
			return validator.validate( "x", v );
		}
		catch {
			return "refused";
		}
	} );
}

describe( "string format", ( ) => {
	it( "gives the same answer at each call, whatever the flags", ( ) => {
		for( const regex of [/^abc$/, /^abc$/g, /^abc$/y, /^abc$/gy] ) {
			const validator = Shape.string( ).format( regex );
			assert.deepEqual( results( validator, ["abc", "abc", "abc"] ), ["abc", "abc", "abc"], String( regex ) );
		}
	} );

	it( "alternates valid and invalid values without drifting", ( ) => {
		const validator = Shape.string( ).format( /^[a-z]+$/g );
		const values = ["abc", "ABC", "abc", "a1", "xyz"];
		assert.deepEqual( results( validator, values ), ["abc", "refused", "abc", "refused", "xyz"] );
	} );

	it( "tests from the start of the string, even with a lastIndex left by the caller", ( ) => {
		const regex = /abc/y;
		regex.lastIndex = 2;
		const validator = Shape.string( ).format( regex );
		assert.deepEqual( results( validator, ["abc", "xabc", "abc"] ), ["abc", "refused", "abc"] );
	} );

	it( "keeps sticky: the match must start at the first character", ( ) => {
		const validator = Shape.string( ).format( /abc/y );
		assert.deepEqual( results( validator, ["abcd", "xabc"] ), ["abcd", "refused"] );
	} );

	it( "never moves the lastIndex of the regex of the caller", ( ) => {
		const regex = /^abc$/g;
		regex.lastIndex = 1;
		const validator = Shape.string( ).format( regex );
		results( validator, ["abc", "abc"] );
		assert.equal( regex.lastIndex, 1 );
	} );

	it( "two validators sharing a regex do not disturb each other", ( ) => {
		const regex = /^abc$/g;
		const first = Shape.string( ).format( regex );
		const second = Shape.string( ).format( regex );
		const interleaved = [first, second, first, second].map( v => results( v, ["abc"] )[0] );
		assert.deepEqual( interleaved, ["abc", "abc", "abc", "abc"] );
	} );
} );
