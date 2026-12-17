// The Postgres driver without a server: the settings imposed by z4js (UTC session,
// verified TLS, read-only) are checked when the connection is created, before any
// connection (postgres.js connects at the first query).

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { dialectOf } from "../src/dialect";
import database from "../src/postgresql";
import type { PostgresqlOptions } from "../src/postgresql";

/**
 * Creates the connection and closes it at once: true if accepted.
 */
async function accepted( url: string, options?: PostgresqlOptions ): Promise<boolean> {
	const sql = database( url, options );
	await sql.end( );
	return true;
}

describe( "TLS", ( ) => {
	it( "is optional on a loopback address only", async ( ) => {
		assert.ok( await accepted( "postgres://app@127.0.0.1/app" ) );
		assert.throws( ( ) => database( "postgres://app@db.example.com/app" ), /TLS is required/ );
	} );

	it( "a name is not a loopback address, even localhost", ( ) => {
		assert.throws( ( ) => database( "postgres://app@localhost/app" ), /TLS is required/ );
	} );

	it( "accepts a verified TLS anywhere", async ( ) => {
		assert.ok( await accepted( "postgres://app@db.example.com/app", { ssl: true } ) );
		assert.ok( await accepted( "postgres://app@db.example.com/app", { ssl: "verify-full" } ) );
		assert.ok( await accepted( "postgres://app@db.example.com/app", { ssl: { ca: "-----BEGIN CERTIFICATE-----" } } ) );
	} );

	it( "refuses a TLS without verification, loopback included", ( ) => {
		for( const ssl of ["require", "allow", "prefer"] as const ) {
			assert.throws( ( ) => database( "postgres://app@127.0.0.1/app", { ssl } ), /without verification/ );
		}

		assert.throws( ( ) => database( "postgres://app@db.example.com/app", { ssl: { rejectUnauthorized: false } } ), /without verification/ );
		assert.throws( ( ) => database( "postgres://app@db.example.com/app", { ssl: { checkServerIdentity: ( ): Error => undefined } } ), /without verification/ );
	} );

	it( "sees the mode given by the URL", ( ) => {
		assert.throws( ( ) => database( "postgres://app@db.example.com/app?sslmode=require" ), /without verification/ );
	} );
} );

describe( "session", ( ) => {
	it( "is in UTC, a TimeZone parameter is refused", ( ) => {
		assert.throws( ( ) => database( "postgres://app@127.0.0.1/app?TimeZone=Europe/Paris" ), /UTC/ );
	} );

	it( "readOnly cannot be overridden by the URL", ( ) => {
		const url = "postgres://app@127.0.0.1/app?default_transaction_read_only=false";
		assert.throws( ( ) => database( url, { readOnly: true } ), /readOnly is overridden/ );
	} );

	it( "the connection carries the Postgres dialect, and stays the sql of postgres.js", async ( ) => {
		const sql = database( "postgres://app@127.0.0.1/app", { readOnly: true } );

		assert.equal( dialectOf( sql ).name, "postgresql" );
		assert.equal( typeof sql.listen, "function" );
		assert.equal( sql.options.connection.TimeZone, "UTC" );
		assert.equal( sql.options.connection.default_transaction_read_only, true );
		await sql.end( );
	} );
} );
