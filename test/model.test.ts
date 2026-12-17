// Databases and models, on SQLite: open (migration, versions, validation), the
// transactions of a database (commit, rollback, savepoint, parallel queries, a work
// that outlives its transaction), the registry, the connections, read-only databases,
// the copy of a database into another one, the dry run.

import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { Database, MigrationError, Model } from "../src/index";
import type { Db, DbRoot } from "../src/index";
import sqlite from "../src/sqlite";
import type { SqliteDb } from "../src/sqlite";
import { tempDir } from "./helpers";

/**
 * One table of strings, filled by its migration too.
 */
class ValuesModel extends Model<SqliteDb> {
	/**
	 * In Database.main.
	 */
	constructor( ) {
		super( "values", { priority: 50 } );
	}

	/**
	 * Creates the table and writes a first value, through this.db.
	 */
	override async onMigrate( db: Db, version: number ): Promise<number> {
		await db`create table if not exists vals ( v text not null )`;

		// this.db is the migration transaction here
		await this.add( "migration" );
		return Math.max( version, 1 );
	}

	/**
	 * Adds a value.
	 */
	async add( v: string ) {
		await this.db`insert into vals ( v ) values ( ${v} )`;
	}

	/**
	 * Every value, in their order of insertion.
	 */
	async all( ): Promise<string[]> {
		const rows = await this.db`select v from vals order by rowid`;
		return rows.map( r => r.v as string );
	}
}

const values = new ValuesModel( );

/**
 * A model without table, in the given database.
 */
class EmptyModel extends Model {
	/**
	 * Registers it in the database.
	 */
	constructor( name: string, database: Database ) {
		super( name, { database } );
	}
}

/**
 * The SQLite file name in a new temporary folder.
 */
function newFile( ): string {
	return join( tempDir( ), "test.db" );
}

/**
 * The table names of an SQLite file, read without z4js.
 */
function tablesOf( file: string ): string[] {
	const db = new DatabaseSync( file );
	const rows = db.prepare( "select name from sqlite_master where type = 'table' order by name" ).all( );
	db.close( );
	return rows.map( r => r.name as string );
}

// the steps depend on each other: one suite, run in order
describe( "transaction", ( ) => {
	const sql = sqlite( newFile( ) );
	after( ( ) => sql.end( ) );

	it( "this.db before open is a programming error", async ( ) => {
		await assert.rejects( values.all( ), /before main.open/ );
		await assert.rejects( Database.main.transaction( async ( ) => { } ), /transaction before open/ );
	} );

	it( "the migration runs in its transaction, through this.db", async ( ) => {
		await Database.main.open( sql );
		assert.deepEqual( await values.all( ), ["migration"] );
	} );

	it( "commits when the function resolves", async ( ) => {
		await Database.main.transaction( async ( ) => {
			await values.add( "a" );
			await values.add( "b" );
		} );

		const last = ( await values.all( ) ).slice( -2 );
		assert.deepEqual( last, ["a", "b"] );
	} );

	it( "rolls back everything when it throws", async ( ) => {
		const before = await values.all( );

		const failing = Database.main.transaction( async ( ) => {
			await values.add( "lost" );
			throw new Error( "boom" );
		} );

		await assert.rejects( failing, /boom/ );
		assert.deepEqual( await values.all( ), before );
	} );

	it( "inside another one: a savepoint, its failure can be caught", async ( ) => {
		const before = await values.all( );

		await Database.main.transaction( async ( ) => {
			await values.add( "outer" );

			const inner = Database.main.transaction( async ( ) => {
				await values.add( "inner" );
				throw new Error( "inner" );
			} );

			await inner.catch( ( ) => { } );
			await Promise.all( [values.add( "p1" ), values.add( "p2" )] );
		} );

		assert.deepEqual( await values.all( ), [...before, "outer", "p1", "p2"] );
	} );

	it( "the failure of the outer one drops the inner one too", async ( ) => {
		const before = await values.all( );

		const failing = Database.main.transaction( async ( ) => {
			await Database.main.transaction( async ( ) => values.add( "inner" ) );
			throw new Error( "outer" );
		} );

		await assert.rejects( failing );
		assert.deepEqual( await values.all( ), before );
	} );

	it( "a work that outlives its transaction is refused clearly", async ( ) => {
		let late: Promise<void>;

		await Database.main.transaction( async ( ) => {
			late = new Promise( r => setTimeout( r, 10 ) ).then( ( ) => values.add( "late" ) );
		} );

		await assert.rejects( late, /transaction already ended/ );
	} );

	it( "the version is recorded in z4_versions", async ( ) => {
		const [row] = await sql`select version from z4_versions where model = ${"values"}`;
		assert.equal( row.version, 1 );
	} );
} );

describe( "registry", ( ) => {
	it( "refuses a model created after the open of its database", ( ) => {
		assert.throws( ( ) => new EmptyModel( "late", Database.main ), /after main.open/ );
	} );

	it( "refuses a model name twice in a database, not in two", ( ) => {
		const first = new Database( "names-1" );
		const second = new Database( "names-2" );
		new EmptyModel( "same", first );

		assert.throws( ( ) => new EmptyModel( "same", first ), /already registered/ );
		assert.doesNotThrow( ( ) => new EmptyModel( "same", second ) );
	} );

	it( "refuses a database name twice", ( ) => {
		new Database( "twice" );
		assert.throws( ( ) => new Database( "twice" ), /unique/ );
	} );
} );

describe( "connections", ( ) => {
	it( "refuses a connection not made by z4js", async ( ) => {
		const plain = ( ( ) => { } ) as unknown as DbRoot;
		await assert.rejects( new Database( "plain" ).open( plain ), /made by z4js/ );
	} );

	it( "refuses a connection already given to another database", async ( ) => {
		const sql = sqlite( newFile( ) );
		after( ( ) => sql.end( ) );

		await new Database( "owner" ).open( sql );
		await assert.rejects( new Database( "thief" ).open( sql ), /already given/ );
	} );

	it( "refuses to open a database twice", async ( ) => {
		const sql = sqlite( newFile( ) );
		after( ( ) => sql.end( ) );

		const db = new Database( "once" );
		await db.open( sql );
		await assert.rejects( db.open( sql ), /already opened/ );
	} );
} );

describe( "versions", ( ) => {
	it( "renames __versions of older versions, and keeps its versions", async ( ) => {
		// a database written by an older version of z4js
		const file = newFile( );
		const old = new DatabaseSync( file );
		old.exec( "create table __versions ( model text primary key, version integer not null )" );
		old.exec( "insert into __versions ( model, version ) values ( 'kept', 3 )" );
		old.close( );

		let received = -1;

		/**
		 * Records the version it receives.
		 */
		class KeptModel extends Model {
			/**
			 * In its own database.
			 */
			constructor( database: Database ) {
				super( "kept", { database } );
			}

			/**
			 * Nothing to migrate: keeps its version.
			 */
			override async onMigrate( _db: Db, version: number ): Promise<number> {
				received = version;
				return version;
			}
		}

		const database = new Database( "upgraded" );
		new KeptModel( database );

		const sql = sqlite( file );
		after( ( ) => sql.end( ) );
		await database.open( sql );

		assert.equal( received, 3 );
		assert.deepEqual( tablesOf( file ), ["z4_versions"] );
	} );

	it( "refuses a version lower than the stored one", async ( ) => {
		/**
		 * Goes back in version.
		 */
		class BackModel extends Model {
			/**
			 * In its own database.
			 */
			constructor( database: Database ) {
				super( "back", { database } );
			}

			/**
			 * 1 the first time, 0 the second.
			 */
			override async onMigrate( _db: Db, version: number ): Promise<number> {
				return version === 0 ? 1 : 0;
			}
		}

		const file = newFile( );
		const first = new Database( "back-1" );
		new BackModel( first );
		const sql1 = sqlite( file );
		await first.open( sql1 );
		await sql1.end( );

		const second = new Database( "back-2" );
		new BackModel( second );
		const sql2 = sqlite( file );
		after( ( ) => sql2.end( ) );

		await assert.rejects( second.open( sql2 ), MigrationError );
	} );
} );

describe( "read-only and copy", ( ) => {
	// the source: a file written by another application
	const sourceFile = newFile( );
	const writer = new DatabaseSync( sourceFile );
	writer.exec( "create table customers ( name text not null )" );
	writer.exec( "insert into customers ( name ) values ( 'ada' ), ( 'bob' )" );
	writer.close( );

	/**
	 * The customers of the source: reads only, checks its table at startup.
	 */
	class CustomersModel extends Model<SqliteDb> {
		/**
		 * In the read-only database.
		 */
		constructor( database: Database ) {
			super( "customers", { database } );
		}

		/**
		 * The table must exist: nothing creates it here.
		 */
		override async onValidate( db: Db ): Promise<void> {
			if( !await this.hasTable( db, "customers" ) ) {
				throw new Error( "table customers missing" );
			}
		}

		/**
		 * Every name.
		 */
		async names( ): Promise<string[]> {
			const rows = await this.db`select name from customers order by name`;
			return rows.map( r => r.name as string );
		}
	}

	it( "refuses a model that defines onMigrate", ( ) => {
		/**
		 * Would create a table in a read-only database.
		 */
		class WriterModel extends Model {
			/**
			 * In a read-only database.
			 */
			constructor( ) {
				super( "writer", { database: new Database( "ro-writer", { readOnly: true } ) } );
			}

			/**
			 * Never run.
			 */
			override async onMigrate( _db: Db, version: number ): Promise<number> {
				return version;
			}
		}

		assert.throws( ( ) => new WriterModel( ), /read-only/ );
	} );

	it( "refuses a connection that can write", async ( ) => {
		const database = new Database( "ro-refused", { readOnly: true } );
		new CustomersModel( database );

		const sql = sqlite( sourceFile );
		after( ( ) => sql.end( ) );

		await assert.rejects( database.open( sql ), /open its connection read-only/ );
	} );

	it( "refuses to start when a model does not find what it needs", async ( ) => {
		const database = new Database( "ro-empty", { readOnly: true } );
		new CustomersModel( database );

		// a database without the table customers
		const file = newFile( );
		const writer = new DatabaseSync( file );
		writer.exec( "create table other ( v text )" );
		writer.close( );

		const sql = sqlite( file, { readOnly: true } );
		after( ( ) => sql.end( ) );
		await assert.rejects( database.open( sql ), /validation failed:\ncustomers: table customers missing/ );
	} );

	it( "reads the source, then a model of another database copies it in its migration", async ( ) => {
		// the source, read-only: no versions table, nothing written
		const legacy = new Database( "legacy", { readOnly: true } );
		const customers = new CustomersModel( legacy );

		const source = sqlite( sourceFile, { readOnly: true } );
		after( ( ) => source.end( ) );
		await legacy.open( source );

		assert.deepEqual( await customers.names( ), ["ada", "bob"] );
		assert.deepEqual( tablesOf( sourceFile ), ["customers"] );

		/**
		 * The copy of the customers: filled from the source when its table is created.
		 */
		class ClientsModel extends Model<SqliteDb> {
			/**
			 * In the target database.
			 */
			constructor( database: Database ) {
				super( "clients", { database } );
			}

			/**
			 * Creates the table, filled from the source (outside the migration
			 * transaction: another database).
			 */
			override async onMigrate( db: Db, version: number ): Promise<number> {
				if( !await this.hasTable( db, "clients" ) ) {
					await db`create table clients ( name text not null )`;

					for( const name of await customers.names( ) ) {
						await db`insert into clients ( name ) values ( ${name} )`;
					}
				}

				return Math.max( version, 1 );
			}

			/**
			 * Every name.
			 */
			async names( ): Promise<string[]> {
				const rows = await this.db`select name from clients order by name`;
				return rows.map( r => r.name as string );
			}
		}

		const target = new Database( "target" );
		const clients = new ClientsModel( target );

		const sql = sqlite( newFile( ) );
		after( ( ) => sql.end( ) );
		await target.open( sql );

		assert.deepEqual( await clients.names( ), ["ada", "bob"] );
	} );
} );

describe( "check", ( ) => {
	/**
	 * Creates its table, then fails when asked.
	 */
	class FragileModel extends Model {
		/**
		 * In its own database; fails: its migration throws after creating the table.
		 */
		constructor( database: Database, private readonly _fails: boolean ) {
			super( "fragile", { database } );
		}

		/**
		 * Creates the table, then throws if it fails.
		 */
		override async onMigrate( db: Db, version: number ): Promise<number> {
			await db`create table fragile ( v text )`;
			if( this._fails ) {
				throw new Error( "broken" );
			}

			return Math.max( version, 1 );
		}
	}

	it( "reports the failing model and leaves nothing", async ( ) => {
		const file = newFile( );
		const database = new Database( "dry-failing" );
		new FragileModel( database, true );

		const sql = sqlite( file );
		after( ( ) => sql.end( ) );

		const failure = await database.check( sql );
		assert.equal( failure.model, "fragile" );
		assert.deepEqual( tablesOf( file ), [] );
	} );

	it( "returns null when every migration passes, and leaves nothing", async ( ) => {
		const file = newFile( );
		const database = new Database( "dry-passing" );
		new FragileModel( database, false );

		const sql = sqlite( file );
		after( ( ) => sql.end( ) );

		assert.equal( await database.check( sql ), null );
		assert.deepEqual( tablesOf( file ), [] );
	} );
} );
