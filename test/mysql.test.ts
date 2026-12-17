// The MySQL / MariaDB driver of z4js. The settings refused at creation are tested
// without a server. The rest runs against a test server whose settings are in the JSON
// file named by Z4_MYSQL_TEST ({ host, port, user, database, password, ca? }), and is
// skipped without it: TLS, values, helpers, transactions, the pool, the conformance of
// UserManager and SessionManager, Database (single instance, read-only, no dry run).
// Every table of the test database is dropped first.
//
// The server tests are in one suite, whose hooks clean the database first and close
// the pools last: hooks at the level of the module would run as soon as the tests
// declared so far are done, while the module still awaits.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { after, before, describe, it } from "node:test";
import { Database, SessionManager, UserManager } from "../src/index";
import database from "../src/mysql";
import { Connection } from "../src/mysql/connection";
import type { MysqlOptions, MysqlSql, MysqlTransaction } from "../src/mysql";
import { testSessionStore, testUserStore } from "../src/testing";

describe( "settings refused at creation", ( ) => {
	it( "a password or an option in the URL", ( ) => {
		assert.throws( ( ) => database( "mysql://app:secret@127.0.0.1/shop" ), /password in the URL/ );
		assert.throws( ( ) => database( "mysql://app@127.0.0.1/shop?ssl=false" ), /options in the URL/ );
	} );

	it( "a URL without user or database", ( ) => {
		assert.throws( ( ) => database( "mysql://127.0.0.1/shop" ), /user, a host and a database/ );
		assert.throws( ( ) => database( "mysql://app@127.0.0.1" ), /user, a host and a database/ );
	} );

	it( "no TLS outside a loopback address, even localhost", ( ) => {
		assert.throws( ( ) => database( "mysql://app@db.example.com/shop", { tls: false } ), /TLS is required/ );
		assert.throws( ( ) => database( "mysql://app@localhost/shop", { tls: false } ), /TLS is required/ );
		assert.doesNotThrow( ( ) => database( "mysql://app@127.0.0.1/shop" ) );
	} );

	it( "an unknown zone, an invalid max", ( ) => {
		assert.throws( ( ) => database( "mysql://app@127.0.0.1/shop", { datetimeZone: "Mars/Olympus" } ), /unknown datetimeZone/ );
		assert.throws( ( ) => database( "mysql://app@127.0.0.1/shop", { max: 0 } ), /max/ );
	} );
} );

describe( "packets received in chunks", ( ) => {
	// largest payload of one packet (connection.ts): a larger one goes on in the next
	const MAX_PACKET = 0xffffff;

	// the reassembly of a Connection, driven without a server: its private members,
	// reached through a cast (a test of the protocol, not of the API)
	interface Receiver {
		_receive( chunk: Buffer ): void;	// cuts the chunk into payloads
		_read( ): Promise<Buffer>;			// the next payload delivered
		_packets: Buffer[];					// the payloads delivered
		_partial: Buffer[];					// parts of a payload not yet whole
		_seq: number;						// next sequence id
	}

	// largest payload accepted, joined parts included (connection.ts)
	const MAX_ALLOWED_PACKET = 64 * 1024 * 1024;

	/**
	 * The packets of the payloads, as the server sends them: a payload of MAX_PACKET
	 * bytes or more split, ended by a shorter packet (empty for an exact multiple).
	 * Each payload has bytes of its own, to see a byte at the wrong place.
	 */
	function streamOf( sizes: number[] ): { stream: Buffer, payloads: Buffer[], packets: number } {
		const parts: Buffer[] = [];
		const payloads: Buffer[] = [];
		let seq = 0;

		sizes.forEach( ( size, n ) => {
			const payload = Buffer.alloc( size );
			for( let i = 0; i < size; i++ ) {
				payload[i] = ( i * 7 + n ) & 0xff;
			}

			payloads.push( payload );

			// packets of MAX_PACKET bytes, then the last one, shorter, maybe empty
			for( let offset = 0; ; offset += MAX_PACKET ) {
				const length = Math.min( MAX_PACKET, size - offset );
				const header = Buffer.alloc( 4 );
				header.writeUIntLE( length, 0, 3 );
				header[3] = seq++ & 0xff;
				parts.push( header, payload.subarray( offset, offset + length ) );
				if( length < MAX_PACKET ) {
					break;
				}
			}
		} );

		return { stream: Buffer.concat( parts ), payloads, packets: seq };
	}

	/**
	 * The payloads delivered for the stream cut into chunks of the sizes given, in turn.
	 */
	function receive( stream: Buffer, chunkSizes: number[] ): Receiver {
		const receiver = Reflect.construct( Connection, [{}] ) as unknown as Receiver;

		for( let offset = 0, i = 0; offset < stream.length; i++ ) {
			const size = chunkSizes[i % chunkSizes.length];
			receiver._receive( stream.subarray( offset, offset + size ) );
			offset += size;
		}

		return receiver;
	}

	/**
	 * Checks that every cutting of the stream gives the same payloads, and the next
	 * sequence id.
	 */
	function check( sizes: number[], cuttings: number[][] ) {
		const { stream, payloads, packets } = streamOf( sizes );

		for( const cutting of cuttings ) {
			const receiver = receive( stream, cutting );
			const label = `chunks of ${cutting.join( ", " )}`;

			assert.equal( receiver._packets.length, payloads.length, label );
			receiver._packets.forEach( ( p, i ) => assert.ok( p.equals( payloads[i] ), `${label}: payload ${i}` ) );
			assert.equal( receiver._seq, packets & 0xff, label );
		}
	}

	it( "small packets, together or cut anywhere, the header included", ( ) => {
		const sizes = [0, 1, 2, 3, 4, 5, 250, 251, 1000, 65536, 3];
		check( sizes, [[Number.MAX_SAFE_INTEGER], [1], [2], [3], [5], [7, 1, 4093], [16384]] );
	} );

	it( "packets of several MB in TLS records, or irregular chunks", ( ) => {
		check( [8 << 20, 10, 1 << 20], [[16384], [65537, 7, 16381], [Number.MAX_SAFE_INTEGER]] );
	} );

	it( "payloads of MAX_PACKET bytes and more, an exact multiple ended by an empty packet", ( ) => {
		check( [MAX_PACKET, 5, MAX_PACKET + 5, 0], [[65536], [1 << 20, 3], [Number.MAX_SAFE_INTEGER]] );
	} );

	/**
	 * Sends packets of these lengths (zero bytes) in chunks of 1 MB, without building
	 * the whole stream: a new receiver.
	 */
	function sendPackets( lengths: number[] ): Receiver {
		const receiver = Reflect.construct( Connection, [{}] ) as unknown as Receiver;
		const zeros = Buffer.alloc( 1 << 20 );

		lengths.forEach( ( length, seq ) => {
			const header = Buffer.alloc( 4 );
			header.writeUIntLE( length, 0, 3 );
			header[3] = seq;
			receiver._receive( header );

			for( let sent = 0; sent < length; sent += zeros.length ) {
				receiver._receive( zeros.subarray( 0, Math.min( zeros.length, length - sent ) ) );
			}
		} );

		return receiver;
	}

	it( "a payload of MAX_ALLOWED_PACKET bytes is accepted", ( ) => {
		const parts = Math.floor( MAX_ALLOWED_PACKET / MAX_PACKET );
		const last = MAX_ALLOWED_PACKET - parts * MAX_PACKET;
		const receiver = sendPackets( [...Array( parts ).fill( MAX_PACKET ), last] );

		assert.equal( receiver._packets.length, 1 );
		assert.equal( receiver._packets[0].length, MAX_ALLOWED_PACKET );
	} );

	it( "a larger payload closes the connection, its parts dropped", async ( ) => {
		const parts = Math.floor( MAX_ALLOWED_PACKET / MAX_PACKET ) + 1;
		const receiver = sendPackets( [...Array( parts ).fill( MAX_PACKET ), 0] );

		assert.equal( receiver._packets.length, 0 );
		assert.equal( receiver._partial.length, 0 );
		await assert.rejects( receiver._read( ), /payload larger than/ );
	} );
} );

const settingsFile = process.env.Z4_MYSQL_TEST;

/**
 * The settings of the test server.
 */
interface ServerSettings {
	host: string;		// address of the server
	port: number;		// 3306
	user: string;		// test account
	database: string;	// test database, emptied by the tests
	password: string;	// of the account
	ca: string;			// path of the PEM of its authority; absent: no TLS (loopback)
}

if( !settingsFile ) {
	describe( "mysql server", { skip: "Z4_MYSQL_TEST is not set (settings of a test server)" }, ( ) => { } );
}
else {
	const server: ServerSettings = JSON.parse( readFileSync( settingsFile, "utf-8" ) );
	const url = `mysql://${server.user}@${server.host}:${server.port}/${server.database}`;
	const ca = server.ca ? readFileSync( server.ca, "utf-8" ) : undefined;

	describe( "mysql server", ( ) => {
		// every pool opened by the tests, closed at the end
		const pools: MysqlSql[] = [];

		/**
		 * A new pool on the test server, closed at the end of the suite.
		 */
		const connect = ( options: MysqlOptions = {} ): MysqlSql => {
			const sql = database( url, { password: server.password, ca, tls: !!ca, ...options } );
			pools.push( sql );
			return sql;
		};

		const sql = connect( { max: 3 } );

		// a clean database: every table dropped
		before( async ( ) => {
			const tables = await sql`select table_name as name from information_schema.tables where table_schema = database( )`;
			for( const t of tables ) {
				await sql`drop table ${sql( t.name as string )}`;
			}
		} );

		after( async ( ) => {
			for( const p of pools ) {
				await p.end( );
			}
		} );

		describe( "connection", ( ) => {
			it( "verifies TLS: refused without the authority of the server", { skip: !ca && "no TLS on loopback" }, async ( ) => {
				const unverified = database( url, { password: server.password } );
				pools.push( unverified );
				await assert.rejects( Promise.resolve( unverified`select 1` ) );
			} );

			it( "refuses a wrong password", async ( ) => {
				const wrong = connect( { password: "wrong" } );
				await assert.rejects( Promise.resolve( wrong`select 1` ), /Access denied/ );
			} );

			it( "runs many queries at once on a small pool", async ( ) => {
				const all = await Promise.all( Array.from( { length: 20 }, ( _, i ) => sql`select ${i} as i` ) );
				assert.deepEqual( all.map( r => r[0].i ), Array.from( { length: 20 }, ( _, i ) => i ) );
			} );
		} );

		describe( "values", ( ) => {
			it( "writes and reads back every kind of value", async ( ) => {
				await sql`create table vals ( id int primary key, i int, u int unsigned, bi bigint, b tinyint(1), n tinyint,
					d decimal( 10, 2 ), f double, s varchar( 100 ), bin varbinary( 10 ), j json,
					dt datetime( 3 ), ts timestamp( 3 ) null, dd date, tm time( 3 ), e enum( 'a', 'b' ) )`;

				const when = new Date( "2026-12-15T10:20:30.456Z" );
				const row = {
					id: 1, i: -5, u: 4000000000, bi: 9007199254740991, b: true, n: -3, d: "12.50", f: 1.5,
					s: "héllo 😀", bin: Buffer.from( [0, 1, 255] ), j: { a: [1, "x"] }, dt: when, ts: when,
					dd: new Date( "2026-12-15T00:00:00Z" ), tm: "-12:30:00.5", e: "b",
				};

				await sql`insert into vals ${sql( row )}`;
				const [back] = await sql`select * from vals where id = ${1}`;

				assert.deepEqual( { ...back, bin: [...( back.bin as Buffer )] }, { ...row, bin: [0, 1, 255] } );
			} );

			it( "reads a zero date as null", async ( ) => {
				await sql.begin( async tx => {
					await tx`set session sql_mode = ''`;
					await tx`insert into vals ( id, dd ) values ( ${2}, '0000-00-00' )`;
				} );

				const [row] = await sql`select dd from vals where id = ${2}`;
				assert.equal( row.dd, null );
			} );

			it( "refuses an integer beyond Number.MAX_SAFE_INTEGER, written or read", async ( ) => {
				await assert.rejects( Promise.resolve( sql`select ${9007199254740993n} as x` ), /unsupported value/ );
				await assert.rejects( Promise.resolve( sql`select 9007199254740993 as x` ), /MAX_SAFE_INTEGER/ );
			} );

			it( "a value refused in the middle of a row does not break the next query", async ( ) => {
				const single = connect( { max: 1 } );
				await assert.rejects( Promise.resolve( single`select 9007199254740993 as x, 1 as y` ), /MAX_SAFE_INTEGER/ );

				const [row] = await single`select ${1} as one`;
				assert.equal( row.one, 1 );
			} );

		} );

		describe( "dates", ( ) => {
			// [zone, local time read from a DATETIME, the instant expected]
			const LOCAL_TIMES = [
				["Europe/Paris", "2026-01-15 12:00:00.250", "2026-01-15T11:00:00.250Z"],
				["Europe/Paris", "2026-07-15 12:00:00", "2026-07-15T10:00:00.000Z"],
				["Europe/Paris", "2026-03-29 01:59:59", "2026-03-29T00:59:59.000Z"],
				["Europe/Paris", "2026-03-29 02:00:00", "2026-03-29T01:00:00.000Z"],		// does not exist: 03:00
				["Europe/Paris", "2026-03-29 02:30:00", "2026-03-29T01:30:00.000Z"],		// does not exist: 03:30
				["Europe/Paris", "2026-03-29 03:00:00", "2026-03-29T01:00:00.000Z"],
				["Europe/Paris", "2026-10-25 02:30:00", "2026-10-25T00:30:00.000Z"],		// twice: the first one
				["America/New_York", "2026-03-08 02:30:00", "2026-03-08T07:30:00.000Z"],	// does not exist: 03:30
				["America/New_York", "2026-11-01 01:30:00", "2026-11-01T05:30:00.000Z"],	// twice: the first one
				["Asia/Kolkata", "2026-07-01 12:00:00", "2026-07-01T06:30:00.000Z"],		// +05:30, no change
				["Australia/Lord_Howe", "2026-10-04 02:15:00", "2026-10-03T15:45:00.000Z"],	// does not exist: 02:45
				["Australia/Lord_Howe", "2026-04-05 01:45:00", "2026-04-04T14:45:00.000Z"],	// twice: the first one
				["UTC", "2026-03-29 02:30:00.5", "2026-03-29T02:30:00.500Z"],
			];

			it( "reads DATETIME in datetimeZone, as the Date constructor does in the local zone", async ( ) => {
				for( const [zone, local, expected] of LOCAL_TIMES ) {
					const inZone = connect( { datetimeZone: zone } );
					const [row] = await inZone`select cast( ${local} as datetime( 3 ) ) as dt`;
					assert.equal( ( row.dt as Date ).toISOString( ), expected, `${zone} ${local}` );
				}
			} );

			it( "with UTC, a Date written to DATE, DATETIME and TIMESTAMP reads back the same", async ( ) => {
				await sql`create table dates_utc ( id int primary key, d date, dt datetime( 3 ), ts timestamp( 3 ) null )`;
				const when = new Date( "2026-12-15T23:30:00.125Z" );
				const day = new Date( "2026-12-15T00:00:00Z" );
				await sql`insert into dates_utc values ( ${1}, ${day}, ${when}, ${when} )`;

				const [row] = await sql`select d, dt, ts, unix_timestamp( ts ) * 1000 as instant from dates_utc`;
				assert.deepEqual( [row.d, row.dt, row.ts], [day, when, when] );
				assert.equal( Number( row.instant ), when.getTime( ) );
			} );

			it( "with another zone, DATETIME takes a Date, TIMESTAMP and DATE take text (see values.ts)", async ( ) => {
				await sql`create table dates_zone ( id int primary key, d date, dt datetime( 3 ), ts timestamp( 3 ) null )`;
				const newYork = connect( { datetimeZone: "America/New_York" } );
				const when = new Date( "2026-12-15T23:30:00.125Z" );
				await newYork`insert into dates_zone values ( ${1}, ${"2026-12-15"}, ${when}, ${"2026-12-15 23:30:00.125"} )`;

				const [row] = await newYork`select d, dt, ts, cast( dt as char ) as local from dates_zone`;
				assert.deepEqual( [row.d, row.dt, row.ts], [new Date( "2026-12-15T00:00:00Z" ), when, when] );
				assert.equal( row.local, "2026-12-15 18:30:00.125" );
			} );
		} );

		describe( "helpers and identifiers", ( ) => {
			it( "in, values, select, update, quoted identifiers", async ( ) => {
				await sql`create table ${sql( "odd`name" )} ( id int primary key, v varchar( 10 ) )`;
				await sql`insert into ${sql( "odd`name" )} ( id, v ) values ${sql( [[1, "a"], [2, "b"], [3, "c"]] )}`;
				await sql`update ${sql( "odd`name" )} set ${sql( { v: "z" }, "v" )} where id in ${sql( [1, 3] )}`;

				const rows = await sql`select ${sql( ["id", "v"] )} from ${sql( "odd`name" )} order by id`;
				assert.deepEqual( rows.map( r => r.v ), ["z", "b", "z"] );
			} );
		} );

		describe( "transactions", ( ) => {
			it( "commit, rollback, savepoint", async ( ) => {
				await sql`create table tx ( v varchar( 10 ) ) engine = innodb`;

				await sql.begin( async tx => {
					await tx`insert into tx values ( ${"kept"} )`;
					await tx.savepoint( async sp => {
						await sp`insert into tx values ( ${"undone"} )`;
						throw new Error( "inner" );
					} ).catch( ( ) => { } );
				} );

				await assert.rejects( sql.begin( async tx => {
					await tx`insert into tx values ( ${"lost"} )`;
					throw new Error( "outer" );
				} ), /outer/ );

				const rows = await sql`select v from tx`;
				assert.deepEqual( rows.map( r => r.v ), ["kept"] );
			} );

			it( "refuses the root sql inside a transaction", async ( ) => {
				await assert.rejects( sql.begin( async ( ) => {
					await sql`select 1`;
				} ), /use its handle/ );
			} );

			// each test on its own table, its texts never prepared before: the preparation
			// is what used to let the rollback or the commit pass before the statement
			let table = 0;

			/**
			 * A new table with one row ( id 1, v 1 ), and the value v of that row.
			 */
			const newTable = async ( ) => {
				const name = `conc${++table}`;
				await sql`create table ${sql( name )} ( id int primary key, v int ) engine = innodb`;
				await sql`insert into ${sql( name )} values ( 1, 1 )`;
				const value = async ( ) => ( await sql`select v from ${sql( name )} where id = 1` )[0].v;
				return { name, value };
			};

			it( "Promise.all rejected early: the other query is rolled back with the transaction", async ( ) => {
				const t = await newTable( );
				await assert.rejects( sql.begin( async tx => {
					await Promise.all( [tx`update ${sql( t.name )} set v = ${2} where id = 1`, tx`select ${undefined} as x`] );
				} ), /unsupported value/ );

				assert.equal( await t.value( ), 1 );
			} );

			it( "Promise.all rejected by the server: the other query is rolled back with the transaction", async ( ) => {
				const t = await newTable( );
				await assert.rejects( sql.begin( async tx => {
					await Promise.all( [tx`update ${sql( t.name )} set v = ${2} where id = 1`, tx`select * from no_such_table`] );
				} ), /no_such_table/ );

				assert.equal( await t.value( ), 1 );
			} );

			it( "a query started and not awaited runs in the transaction, before its commit", async ( ) => {
				const t = await newTable( );
				let late: Promise<unknown> = null;
				await sql.begin( async tx => {
					late = tx`update ${sql( t.name )} set v = ${3} where id = 1`.then( r => r );
				} );

				await late;
				assert.equal( await t.value( ), 3 );
			} );

			it( "a query started and not awaited is rolled back with the transaction", async ( ) => {
				const t = await newTable( );
				let late: Promise<unknown> = null;
				await assert.rejects( sql.begin( async tx => {
					late = tx`update ${sql( t.name )} set v = ${4} where id = 1`.then( r => r );
					throw new Error( "stop" );
				} ), /stop/ );

				await late;
				assert.equal( await t.value( ), 1 );
			} );

			it( "a query started after the end of its transaction is refused", async ( ) => {
				const t = await newTable( );
				let kept: MysqlTransaction = null;
				await sql.begin( async tx => {
					kept = tx;
				} );

				await assert.rejects( Promise.resolve( kept`update ${sql( t.name )} set v = ${5} where id = 1` ), /transaction is finished/ );
				assert.equal( await t.value( ), 1 );
			} );

			it( "a savepoint rolled back undoes its query not awaited, the transaction goes on", async ( ) => {
				const t = await newTable( );
				await sql.begin( async tx => {
					await tx.savepoint( async sp => {
						void sp`update ${sql( t.name )} set v = ${6} where id = 1`.then( ( ) => { }, ( ) => { } );
						throw new Error( "undo" );
					} ).catch( ( ) => { } );

					await tx`update ${sql( t.name )} set v = v + 10 where id = 1`;
				} );

				assert.equal( await t.value( ), 11 );
			} );

			it( "the connection serves again at once after a rollback", async ( ) => {
				const t = await newTable( );
				const single = connect( { max: 1 } );
				await assert.rejects( single.begin( async tx => {
					await tx`update ${single( t.name )} set v = ${7} where id = 1`;
					throw new Error( "stop" );
				} ), /stop/ );

				// rolled back, and out of any transaction: what it writes now is seen at once
				// by another connection (a consistent read would not see it otherwise)
				assert.equal( await t.value( ), 1 );
				await single`update ${single( t.name )} set v = ${9} where id = 1`;
				assert.equal( await t.value( ), 9 );
			} );
		} );

		describe( "prepared statements", ( ) => {
			/**
			 * The statements prepared so far by the session of tx. MySQL also counts in
			 * Com_stmt_prepare its own second preparation of a statement whose parameters
			 * have another type than it guessed (Com_stmt_reprepare).
			 */
			const prepared = async ( tx: MysqlTransaction ) => {
				const rows = await tx`show session status where variable_name in ( 'Com_stmt_prepare', 'Com_stmt_reprepare' )`;
				const value = ( name: string ) => Number( rows.find( r => ( r.Variable_name as string ).toLowerCase( ) === name ).Value );
				return value( "com_stmt_prepare" ) - value( "com_stmt_reprepare" );
			};

			it( "identical queries at once in a transaction are prepared once", async ( ) => {
				await sql.begin( async tx => {
					const before = await prepared( tx );
					await Promise.all( Array.from( { length: 10 }, ( ) => tx`select ${1} + /* once */ 1 as x` ) );
					await Promise.all( [tx`select ${1} as /* a */ x`, tx`select ${2} as /* b */ x`, tx`select ${1} as /* a */ x`] );
					assert.equal( await prepared( tx ) - before, 3 );
				} );
			} );

			it( "a statement that fails to prepare is not cached: it is prepared again", async ( ) => {
				const single = connect( { max: 1 } );
				await assert.rejects( Promise.resolve( single`select v from later` ), /later/ );

				await single`create table later ( v int )`;
				await single`insert into later values ( ${8} )`;
				const [row] = await single`select v from later`;
				assert.equal( row.v, 8 );
			} );

			it( "the cache of a connection stays bounded: the statements evicted are closed", async ( ) => {
				const single = connect( { max: 1 } );
				const open = async ( ) => Number( ( await sql`show global status like 'Prepared_stmt_count'` )[0].Value );
				await single`select 1`;
				const before = await open( );

				for( let i = 0; i < 150; i++ ) {
					await single`select ${i} as ${single( `x${i}` )}`;
				}

				assert.ok( await open( ) - before <= 100 );
			} );
		} );

		describe( "Database", ( ) => {
			it( "refuses the dry run: MySQL commits create table by itself", async ( ) => {
				const db = new Database( "mysql-check" );
				await assert.rejects( db.check( connect( ) ), /no dry run/ );
			} );

			it( "a second instance on the same database is refused", async ( ) => {
				const first = connect( );
				await new Database( "mysql-first" ).open( first );
				await assert.rejects( new Database( "mysql-second" ).open( connect( ) ), /another instance/ );

				// releases the lock of the single instance: the providers below open theirs
				await first.end( );
			} );

			it( "a read-only connection cannot write", async ( ) => {
				const readOnly = connect( { readOnly: true } );
				await assert.rejects( Promise.resolve( readOnly`insert into tx values ( ${"no"} )` ), /READ ONLY/i );
			} );
		} );

		// the providers of z4js on MySQL: each test on a new pool and new tables; the pool
		// of the previous one is closed first (it holds the lock of the single instance)
		let count = 0;
		let previous: MysqlSql = null;

		/**
		 * A new Database on a new pool, with the models made by create, opened.
		 */
		const inNewDatabase = async <M>( create: ( database: Database ) => M ): Promise<M> => {
			await previous?.end( );
			count++;

			const db = new Database( `mysql-stores-${count}` );
			const made = create( db );
			previous = connect( );
			await db.open( previous );
			return made;
		};

		describe( "UserManager on MySQL", ( ) => {
			testUserStore( async ( ) => {
				const store = await inNewDatabase( db => new UserManager( { database: db, prefix: `u${count + 1}_` } ) );
				const groupId = await store.addGroup( "editors", ["notes/read"] );
				await store.addUser( "alice", "alice password", [groupId] );
				return { store, login: "alice", password: "alice password" };
			} );
		} );

		describe( "SessionManager on MySQL", ( ) => {
			testSessionStore( async ( ) => inNewDatabase( db => new SessionManager( { database: db, prefix: `s${count + 1}_` } ) ) );
		} );
	} );
}
