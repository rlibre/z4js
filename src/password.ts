/**
 *     _____ __
 *    |__   /  / _
 *      /  /  /_| |_
 *     /  /\____   _|
 *    /_____|   |_|
 *
 * @file password.ts
 * @author Etienne Cochard
 *
 * @copyright (c) 2026 R-libre ingenierie
 *
 * Use of this source code is governed by an MIT-style license
 * that can be found in the LICENSE file or at https://opensource.org/licenses/MIT.
 **/

// Password hashing: PBKDF2-SHA256, built in node:crypto (no dependency), slow on
// purpose (about 100 ms) and without memory cost.
//
// Stored form: "pbkdf2-sha256$<iterations>$<salt>$<hash>" (base64url). The algorithm
// and its cost are stored with each password: when ITERATIONS is raised, the old
// passwords still verify, and needsRehash tells to store them again at the next login.
//
// The work runs in the thread pool of libuv: it does not block the event loop.

import { pbkdf2, randomBytes, timingSafeEqual } from "node:crypto";
import { promisify } from "node:util";
import { isString } from "./tools";

const pbkdf2Async = promisify( pbkdf2 );

const ALGORITHM = "pbkdf2-sha256";
const ITERATIONS = 600_000;
const SALT_BYTES = 16;
const HASH_BYTES = 32;

// a longer password is refused before any work (bounds the cost of one attempt)
const MAX_LENGTH = 64;

const STORED_RE = /^pbkdf2-sha256\$(\d+)\$([A-Za-z0-9_-]+)\$([A-Za-z0-9_-]+)$/;

// the salt of the work done without a stored hash (unknown login): fixed, the result
// is thrown away
const NO_HASH_SALT = Buffer.alloc( SALT_BYTES );

/**
 * The password in its normalized form: the same characters typed on two systems may be
 * encoded differently (é as one code point or as e + accent), normalized they give the
 * same hash.
 */
function prepare( password: string ): string {
	return password.normalize( "NFC" );
}

/**
 * True for a non empty string, short enough to be worth hashing.
 */
function acceptable( password: unknown ): password is string {
	const isText = isString( password ) && !!password;
	return isText && password.length <= MAX_LENGTH;
}

/**
 * The PBKDF2 hash of the password, computed in the thread pool of libuv.
 */
function derive( password: string, salt: Buffer, iterations: number ): Promise<Buffer> {
	return pbkdf2Async( prepare( password ), salt, iterations, HASH_BYTES, "sha256" );
}

/**
 * The parts of a stored value: m[1] the iterations, m[2] the salt, m[3] the hash.
 * null if the value is not a string in the stored form.
 */
function parseStored( stored: string ): RegExpExecArray {
	if( !isString( stored ) ) {
		return null;
	}

	return STORED_RE.exec( stored );
}

/**
 * Hashes a password with a new salt, in the stored form. Throws a TypeError for an
 * empty or too long password.
 */
export async function hashPassword( password: string ): Promise<string> {
	// throws for a password that is not acceptable
	if( !acceptable( password ) ) {
		throw new TypeError( "password: invalid value" );
	}

	// a new salt, then the hash with the current settings
	const salt = randomBytes( SALT_BYTES );
	const hash = await derive( password, salt, ITERATIONS );

	const saltText = salt.toString( "base64url" );
	const hashText = hash.toString( "base64url" );
	return `${ALGORITHM}$${ITERATIONS}$${saltText}$${hashText}`;
}

/**
 * False for a wrong password, an invalid password, or a stored value null or
 * malformed. Without a valid stored value (unknown login, account without local
 * password), the same hashing work is done: the answer time does not tell which
 * accounts exist. The comparison takes the same time whatever the number of matching
 * bytes.
 */
export async function verifyPassword( password: string, stored: string ): Promise<boolean> {
	// returns false at once for a password not acceptable, whatever the account
	if( !acceptable( password ) ) {
		return false;
	}

	// no valid stored value: the same work, then returns false
	const m = parseStored( stored );
	if( !m ) {
		await derive( password, NO_HASH_SALT, ITERATIONS );
		return false;
	}

	// the password hashed with the salt and the cost of the stored value
	const expected = Buffer.from( m[3], "base64url" );
	const salt = Buffer.from( m[2], "base64url" );
	const iterations = Number( m[1] );
	const hash = await derive( password, salt, iterations );

	// compared in constant time (timingSafeEqual throws on different lengths)
	const isSameLength = hash.length === expected.length;
	return isSameLength && timingSafeEqual( hash, expected );
}

/**
 * True when the stored hash is weaker than the current settings (or malformed): store
 * it again (hashPassword) once the password is verified.
 */
export function needsRehash( stored: string ): boolean {
	// returns true for a malformed stored value
	const m = parseStored( stored );
	if( !m ) {
		return true;
	}

	// weaker: fewer iterations than now
	const iterations = Number( m[1] );
	return iterations < ITERATIONS;
}
