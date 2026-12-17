// The providers of z4js against the conformance suites of @r-libre/z4js/testing:
// UserManager and SessionManager on SQLite, SessionManager in memory. Plus the copy of
// the users and groups of an older database of z4js.

import assert from "node:assert/strict";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, describe, it } from "node:test";
import { Database, SessionManager, UserManager, hashPassword } from "../src/index";
import sqlite from "../src/sqlite";
import type { SqliteSql } from "../src/sqlite";
import { testSessionStore, testUserStore } from "../src/testing";
import { tempDir } from "./helpers";

// the connections opened by the tests, closed at the end of the file
const connections: SqliteSql[] = [];
after( async ( ) => {
	for( const sql of connections ) {
		await sql.end( );
	}
} );

let count = 0;

/**
 * A new database of its own, on the SQLite file (a new one by default), opened once
 * the models made by create are registered. Returns what create made.
 */
async function inNewDatabase<M>( create: ( database: Database ) => M, file = join( tempDir( ), "test.db" ) ): Promise<M> {
	count++;
	const database = new Database( `stores-${count}` );
	const made = create( database );

	const sql = sqlite( file );
	connections.push( sql );
	await database.open( sql );
	return made;
}

describe( "UserManager", ( ) => {
	testUserStore( async ( ) => {
		const store = await inNewDatabase( database => new UserManager( { database } ) );
		const groupId = await store.addGroup( "editors", ["notes/read"] );
		await store.addUser( "alice", "alice password", [groupId] );
		return { store, login: "alice", password: "alice password" };
	} );

	it( "copies the users and groups of an older database, and leaves its tables", async ( ) => {
		// the tables of an older version of z4js, one group and one user
		const file = join( tempDir( ), "old.db" );
		const old = new DatabaseSync( file );
		old.exec( "create table groups ( id text primary key, name text not null unique, rights json not null default '[]' )" );
		old.exec( "create table users ( id text primary key, login text not null unique, grps json not null default '[]', password text )" );
		old.prepare( "insert into groups ( id, name, rights ) values ( 'g1', 'editors', '[\"notes/read\"]' )" ).run( );
		old.prepare( "insert into users ( id, login, grps, password ) values ( 'u1', 'alice', '[\"g1\"]', ? )" ).run( await hashPassword( "alice password" ) );
		old.close( );

		// copied: same ids, same password
		const store = await inNewDatabase( database => new UserManager( { database } ), file );
		assert.equal( await store.verifyPassword( "alice", "alice password" ), "u1" );
		assert.deepEqual( await store.get( "u1" ), { id: "u1", login: "alice", groups: ["g1"] } );
		assert.deepEqual( await store.groups( ), [{ id: "g1", name: "editors", rights: ["notes/read"] }] );

		// the old tables are still there
		const check = new DatabaseSync( file, { readOnly: true } );
		const tables = check.prepare( "select name from sqlite_master where type = 'table' order by name" ).all( ).map( r => r.name );
		check.close( );
		assert.ok( tables.includes( "users" ) && tables.includes( "groups" ) );
	} );
} );

describe( "SessionManager in a database", ( ) => {
	testSessionStore( async ( ) => inNewDatabase( database => new SessionManager( { database } ) ) );
} );

describe( "SessionManager in memory", ( ) => {
	testSessionStore( async ( ) => new SessionManager( { memory: true } ) );

	it( "refuses memory with a database", ( ) => {
		assert.throws( ( ) => new SessionManager( { memory: true, database: Database.main } ), /exclude each other/ );
	} );
} );
