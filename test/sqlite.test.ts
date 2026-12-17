// The SQLite wrapper: the exclusive connection (single instance), the cache of prepared
// statements after a change of the schema.

import assert from "node:assert/strict";
import { join } from "node:path";
import { describe, it } from "node:test";
import sqlite from "../src/sqlite";
import { tempDir } from "./helpers";

describe( "exclusive", ( ) => {
	it( "a second connection to the file is refused, the first one works", async ( ) => {
		// the exclusive connection, with a table and a value
		const file = join( tempDir( ), "excl.db" );
		const first = sqlite( file, { exclusive: true } );
		await first`create table t ( v text )`;
		await first`insert into t ( v ) values ( ${"a"} )`;

		// a second instance fails to open; any other connection fails at its first query
		assert.throws( ( ) => sqlite( file, { exclusive: true } ), /used by another instance/ );
		const other = sqlite( file );
		await assert.rejects( Promise.resolve( other`select v from t` ), /locked/ );
		await other.end( );

		// the first one still works
		const rows = await first`select v from t`;
		assert.deepEqual( rows.map( r => r.v ), ["a"] );
		await first.end( );

		// released at the end: open again
		const again = sqlite( file, { exclusive: true } );
		await again.end( );
	} );

	it( "without exclusive, two connections share the file", async ( ) => {
		// a writes, b reads what a wrote
		const file = join( tempDir( ), "shared.db" );
		const a = sqlite( file );
		const b = sqlite( file );
		await a`create table t ( v text )`;
		await a`insert into t ( v ) values ( ${"x"} )`;

		const [row] = await b`select count(*) as n from t`;
		assert.equal( row.n, 1 );

		// both closed
		await a.end( );
		await b.end( );
	} );

	it( "refuses exclusive with readOnly", ( ) => {
		const file = join( tempDir( ), "ro.db" );
		assert.throws( ( ) => sqlite( file, { exclusive: true, readOnly: true } ), /exclude each other/ );
	} );
} );

// the same tests with the cache of prepared statements and without it
for( const cacheSize of [100, 0] ) {
	describe( `schema changes, cacheSize ${cacheSize}`, ( ) => {
		/**
		 * The rows of select * from t, as plain objects.
		 */
		const all = async ( sql: ReturnType<typeof sqlite> ) => ( await sql`select * from t` ).map( r => ( { ...r } ) );

		it( "a column added is read at once, converted by its type", async ( ) => {
			const sql = sqlite( ":memory:", { cacheSize } );
			await sql`create table t ( v text )`;
			await sql`insert into t values ( ${"1"} )`;
			assert.deepEqual( await all( sql ), [{ v: "1" }] );

			await sql`alter table t add column flag boolean default 1`;
			assert.deepEqual( await all( sql ), [{ v: "1", flag: true }] );
			assert.deepEqual( await all( sql ), [{ v: "1", flag: true }] );
			await sql.end( );
		} );

		it( "a column dropped disappears without an error", async ( ) => {
			const sql = sqlite( ":memory:", { cacheSize } );
			await sql`create table t ( v text, j json )`;
			await sql`insert into t values ( ${"1"}, ${{ a: 1 }} )`;
			assert.deepEqual( await all( sql ), [{ v: "1", j: { a: 1 } }] );

			await sql`alter table t drop column j`;
			assert.deepEqual( await all( sql ), [{ v: "1" }] );
			await sql.end( );
		} );

		it( "a table dropped and created again with other types is converted by the new ones", async ( ) => {
			const sql = sqlite( ":memory:", { cacheSize } );
			await sql`create table t ( v boolean )`;
			await sql`insert into t values ( ${true} )`;
			assert.deepEqual( await all( sql ), [{ v: true }] );

			await sql`drop table t`;
			await sql`create table t ( v json, d date )`;
			await sql`insert into t values ( ${[1, 2]}, ${"2026-12-16"} )`;
			assert.deepEqual( await all( sql ), [{ v: [1, 2], d: new Date( "2026-12-16" ) }] );
			await sql.end( );
		} );

		it( "a statement with returning, after a change, runs once and gives the new columns", async ( ) => {
			const sql = sqlite( ":memory:", { cacheSize } );
			await sql`create table t ( v int )`;
			const insert = ( v: number ) => sql`insert into t ( v ) values ( ${v} ) returning *`;
			await insert( 1 );

			await sql`alter table t add column flag boolean default 0`;
			const rows = ( await insert( 2 ) ).map( r => ( { ...r } ) );
			assert.deepEqual( rows, [{ v: 2, flag: false }] );

			const [count] = await sql`select count( * ) as n from t`;
			assert.equal( count.n, 2 );
			await sql.end( );
		} );

		it( "a migration rolled back gives back the columns of before", async ( ) => {
			const sql = sqlite( ":memory:", { cacheSize } );
			await sql`create table t ( v text )`;
			await sql`insert into t values ( ${"1"} )`;
			await all( sql );

			// the migration sees its column, then is rolled back
			await assert.rejects( sql.begin( async tx => {
				await tx`alter table t add column j json`;
				await tx`update t set j = ${{ a: 1 }}`;
				assert.deepEqual( ( await tx`select * from t` ).map( r => ( { ...r } ) ), [{ v: "1", j: { a: 1 } }] );
				throw new Error( "undo" );
			} ), /undo/ );

			assert.deepEqual( await all( sql ), [{ v: "1" }] );
			await sql.end( );
		} );

		it( "a change made by another connection is seen", async ( ) => {
			const file = join( tempDir( ), `other-${cacheSize}.db` );
			const reader = sqlite( file, { cacheSize } );
			const editor = sqlite( file );
			await editor`create table t ( v text )`;
			await editor`insert into t values ( ${"1"} )`;
			assert.deepEqual( await all( reader ), [{ v: "1" }] );

			await editor`alter table t add column flag boolean default 1`;
			assert.deepEqual( await all( reader ), [{ v: "1", flag: true }] );

			await editor.end( );
			await reader.end( );
		} );
	} );
}
