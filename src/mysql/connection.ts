/**
 *     _____ __
 *    |__   /  / _
 *      /  /  /_| |_
 *     /  /\____   _|
 *    /_____|   |_|
 *
 * @file mysql/connection.ts
 * @author Etienne Cochard
 *
 * @copyright (c) 2026 R-libre ingenierie
 *
 * Use of this source code is governed by an MIT-style license
 * that can be found in the LICENSE file or at https://opensource.org/licenses/MIT.
 **/

// One connection to a MySQL or MariaDB server, reduced to what z4js needs (secondary
// target: a small surface that can only do what is safe):
//
// 1. TCP, then the greeting of the server (protocol 10).
// 2. TLS when asked (required outside loopback by mysql.ts): always verified, chain and
//    host name (option ca for a certificate authority of its own).
// 3. Authentication: mysql_native_password (MariaDB) or caching_sha2_password (MySQL 8).
//    When the latter needs the full password: sent over TLS if the connection uses it,
//    otherwise encrypted with the RSA public key of the server, whose retrieval is
//    allowed only when the socket is really connected to a loopback address (127.0.0.0/8,
//    ::1): a substituted key is impossible there. Any other method is refused
//    (mysql_clear_password, sha256_password, ed25519...).
// 4. Commands, one at a time: COM_QUERY for statements without parameters nor rows
//    (session settings, transactions), and the prepared statements (binary protocol) for
//    everything else: values are never written into the SQL text. Prepared statements
//    are cached per connection.
//
// utf8mb4 only (or latin1 declared for legacyUtf8Latin1, see mysql.ts); no compression;
// a second result set is refused. Packets of 16 MB and more are split and joined.

import { createHash, constants as cryptoConstants, publicEncrypt } from "node:crypto";
import { connect as netConnect, isIP } from "node:net";
import type { Socket } from "node:net";
import { connect as tlsConnect } from "node:tls";
import type { Row } from "../sql-template";
import { isLoopback } from "../tools";
import { PacketReader, PacketWriter } from "./packets";
import { readValue, writeParams } from "./values";
import type { Column, ValueOptions } from "./values";

// capabilities of the protocol
const CLIENT_LONG_PASSWORD = 0x1;			// MySQL; for MariaDB, this bit says "a MySQL client"
const CLIENT_LONG_FLAG = 0x4;
const CLIENT_CONNECT_WITH_DB = 0x8;
const CLIENT_PROTOCOL_41 = 0x200;
const CLIENT_SSL = 0x800;
const CLIENT_TRANSACTIONS = 0x2000;
const CLIENT_SECURE_CONNECTION = 0x8000;
const CLIENT_PLUGIN_AUTH = 0x80000;
const CLIENT_PLUGIN_AUTH_LENENC_DATA = 0x200000;
const CLIENT_DEPRECATE_EOF = 0x1000000;

// MariaDB extended capability: the type name or the format of a column (json...) in its
// definition, as pairs of a key and a value
const MARIADB_EXTENDED_TYPE_INFO = 1 << 3;

// the key of the format of a text column ("json") in these pairs
const EXTENDED_FORMAT = 1;

// prepared statements kept per connection (least recently used are closed)
const STATEMENT_CACHE_SIZE = 100;

// what z4js needs from the server
const REQUIRED = CLIENT_PROTOCOL_41 | CLIENT_SECURE_CONNECTION | CLIENT_PLUGIN_AUTH | CLIENT_DEPRECATE_EOF;

// status flag of an OK packet: another result set follows
const SERVER_MORE_RESULTS_EXISTS = 0x8;

// commands
const COM_QUIT = 0x01;
const COM_QUERY = 0x03;
const COM_STMT_PREPARE = 0x16;
const COM_STMT_EXECUTE = 0x17;
const COM_STMT_CLOSE = 0x19;

// first byte of the answers
const OK = 0x00;
const MORE_DATA = 0x01;
const EOF = 0xfe;
const ERR = 0xff;

// caching_sha2_password: the second byte of a MORE_DATA packet, and the request of the key
const FAST_AUTH_OK = 3;
const FULL_AUTH = 4;
const REQUEST_PUBLIC_KEY = 2;

// largest payload of one packet: a larger one is split
const MAX_PACKET = 0xffffff;

// largest payload accepted, joined parts included: declared to the server at the
// greeting; a larger one received closes the connection
const MAX_ALLOWED_PACKET = 64 * 1024 * 1024;

/**
 * Where and how to connect.
 */
export interface ConnectionOptions {
	host: string;				// name or address
	port: number;				// 3306 by default
	user: string;				// the account
	password: string;			// its password, "" for none
	database: string;			// the default database
	tls: boolean;				// TLS, always verified
	ca: string;					// PEM of a certificate authority of its own, null for the system ones
	charset: number;			// collation id sent at the greeting: utf8mb4 or latin1
	connectTimeoutMs: number;	// opening, TLS and authentication included
	values: ValueOptions;		// how the values are read and written
}

/**
 * An error of the server (ERR packet), or of the connection.
 */
export class MysqlError extends Error {
	/**
	 * An error with its SQLSTATE (code, as for postgres.js) and its MySQL number.
	 */
	constructor( message: string, readonly code: string, readonly errno: number ) {
		super( `mysql: ${message}` );
		this.name = "MysqlError";
	}
}

/**
 * A prepared statement of the connection.
 */
interface Statement {
	id: number;				// given by the server
	paramCount: number;		// the "?" of its text
}

/**
 * What a statement gives back.
 */
export interface Execution {
	rows: Row[];			// the rows, empty without result set
	affected: number;		// rows changed, for a statement without result set
	insertId: number;		// LAST_INSERT_ID( ), 0 if none
}

// what the greeting of the server says
interface Greeting {
	capabilities: number;		// of the server
	mariadbCapabilities: number;	// MariaDB extended ones, 0 for MySQL
	nonce: Buffer;				// 20 bytes for the authentication
	plugin: string;				// method of authentication proposed
}

/**
 * One connection to the server: its socket, its packets, its commands. Commands run one
 * at a time: each waits for the previous one.
 */
export class Connection {
	private _socket: Socket;				// TCP, then TLS
	private _pending: Buffer[] = [];		// chunks received of a packet not yet whole, in order
	private _pendingBytes = 0;				// their bytes
	private _pendingNeeded = 0;				// bytes they must reach: the header, then the whole packet
	private _partial: Buffer[] = [];		// parts of a payload of MAX_PACKET bytes and more
	private _partialBytes = 0;				// their bytes
	private readonly _packets: Buffer[] = [];	// payloads received, not yet read
	private readonly _waiters: { resolve: ( p: Buffer ) => void, reject: ( e: Error ) => void }[] = [];	// readers waiting for a payload
	private _seq = 0;						// sequence id of the next packet written
	private _error: Error = null;			// set once the connection is lost: every command fails
	private _chain: Promise<unknown> = Promise.resolve( );	// the commands, one after the other
	private _extendedTypes = false;			// MariaDB sends the type name or format of the columns
	private readonly _statements = new Map<string, Statement>( );	// prepared, by SQL text, least recently used first

	/**
	 * Private: made by Connection.open.
	 */
	private constructor( private readonly _options: ConnectionOptions ) {
	}

	/**
	 * Opens a connection: TCP, greeting, TLS, authentication. Throws on a refusal, an
	 * error of the server or after connectTimeoutMs.
	 */
	static async open( options: ConnectionOptions ): Promise<Connection> {
		const connection = new Connection( options );

		// the whole opening bounded by connectTimeoutMs: the socket is destroyed then
		let timer: NodeJS.Timeout = null;
		const timeout = new Promise<never>( ( _, reject ) => {
			timer = setTimeout( ( ) => {
				connection._socket?.destroy( );
				reject( new MysqlError( "connection timeout", "CONNECT_TIMEOUT", 0 ) );
			}, options.connectTimeoutMs );
		} );

		try {
			await Promise.race( [connection._open( ), timeout] );
			return connection;
		}
		finally {
			clearTimeout( timer );
		}
	}

	/**
	 * False once the connection is lost or closed.
	 */
	get isOpen( ): boolean {
		return !this._error;
	}

	// ### Commands #############################################################

	// A command is a whole statement, prepared and executed: nothing of another command
	// can come between, so a statement started in a transaction cannot run after its
	// commit or rollback, and the cache of prepared statements is used by one command at
	// a time. isLive, when given, is asked when the command starts, once those before it
	// are done (a commit, a rollback...): false refuses it, without closing the
	// connection, which may already serve another transaction.

	/**
	 * Runs a statement without parameters nor rows (set, start transaction, commit...).
	 * Returns false when isLive refused it. Throws on an error of the server.
	 */
	query( text: string, isLive: ( ) => boolean = null ): Promise<boolean> {
		return this._serialize( async ( ) => {
			// refused when the transaction is over
			if( isLive && !isLive( ) ) {
				return false;
			}

			this._command( new PacketWriter( ).u8( COM_QUERY ).bytes( Buffer.from( text, "utf-8" ) ) );

			// an OK packet; a result set is read and thrown away
			const p = await this._expectAnswer( );
			if( p[0] !== OK ) {
				await this._skipRows( p );
			}

			return true;
		} );
	}

	/**
	 * Runs a statement with its parameters (converted by toMysql), prepared (from the
	 * cache, or prepared now). Returns null when isLive refused it. Throws on an error of
	 * the server (syntax...), a wrong number of parameters, or a second result set.
	 */
	run( text: string, params: readonly unknown[], isLive: ( ) => boolean = null ): Promise<Execution> {
		return this._serialize( async ( ) => {
			// refused when the transaction is over
			if( isLive && !isLive( ) ) {
				return null;
			}

			const statement = await this._statement( text );
			return this._execute( statement, params );
		} );
	}

	/**
	 * Closes the connection: COM_QUIT, then the socket.
	 */
	async quit( ): Promise<void> {
		// nothing to do once lost
		if( this._error ) {
			return;
		}

		await this._serialize( async ( ) => {
			this._command( new PacketWriter( ).u8( COM_QUIT ) );
		} ).catch( ( ) => { } );

		this._fail( new MysqlError( "connection closed", "CONNECTION_ENDED", 0 ) );
		this._socket.end( );
	}

	// ### Opening ##############################################################

	/**
	 * TCP, greeting, TLS, authentication. Throws on a refusal or an error of the server.
	 */
	private async _open( ): Promise<void> {
		const o = this._options;

		// the socket, then the greeting
		const socket = netConnect( { host: o.host, port: o.port } );
		this._attach( socket );
		await new Promise<void>( ( resolve, reject ) => {
			socket.once( "connect", resolve );
			socket.once( "error", reject );
		} );

		const greeting = this._readGreeting( await this._expectAnswer( ) );

		// what is asked: throws when the server lacks a needed capability
		const missing = REQUIRED & ~greeting.capabilities;
		if( missing ) {
			throw new MysqlError( "server too old (protocol 4.1, plugin authentication and no EOF packets are needed)", "08004", 0 );
		}

		const isMariadb = ( greeting.capabilities & CLIENT_LONG_PASSWORD ) === 0;
		let capabilities = REQUIRED | CLIENT_LONG_FLAG | CLIENT_TRANSACTIONS | CLIENT_PLUGIN_AUTH_LENENC_DATA | CLIENT_CONNECT_WITH_DB;
		if( !isMariadb ) {
			capabilities |= CLIENT_LONG_PASSWORD;
		}

		const mariadbCapabilities = greeting.mariadbCapabilities & MARIADB_EXTENDED_TYPE_INFO;
		this._extendedTypes = mariadbCapabilities !== 0;

		// TLS before anything secret: throws when the server does not offer it
		if( o.tls ) {
			if( !( greeting.capabilities & CLIENT_SSL ) ) {
				throw new MysqlError( "the server does not offer TLS", "08004", 0 );
			}

			capabilities |= CLIENT_SSL;
			this._write( this._greetingStart( capabilities, mariadbCapabilities ) );
			await this._startTls( );
		}

		// the answer to the greeting, with the first proof of the password
		const plugin = greeting.plugin;
		const answer = this._greetingStart( capabilities, mariadbCapabilities )
			.nulString( o.user )
			.lenencBytes( scramble( plugin, o.password, greeting.nonce ) )
			.nulString( o.database )
			.nulString( plugin );

		this._write( answer );
		await this._authenticate( plugin, greeting.nonce );
	}

	/**
	 * Reads the greeting: capabilities, nonce, method. Throws on an error of the server
	 * (host refused, too many connections) or another protocol than 10.
	 */
	private _readGreeting( p: Buffer ): Greeting {
		const r = new PacketReader( p );
		if( r.u8( ) !== 10 ) {
			throw new MysqlError( "unsupported protocol", "08004", 0 );
		}

		// version, connection id, first part of the nonce, capabilities
		r.nulString( );
		r.skip( 4 );
		const part1 = r.bytes( 8 );
		r.skip( 1 );
		const low = r.u16( );
		r.skip( 1 + 2 );
		const high = r.u16( );
		const capabilities = ( high * 0x10000 + low ) >>> 0;

		// the length of the nonce, the reserved bytes (MariaDB: its extended capabilities
		// in the last 4), the second part of the nonce, the method
		const nonceLength = r.u8( );
		r.skip( 6 );
		const extended = r.u32( );
		const isMariadb = ( capabilities & CLIENT_LONG_PASSWORD ) === 0;
		const part2 = r.bytes( Math.max( 13, nonceLength - 8 ) );
		const plugin = r.nulString( );

		const nonce = Buffer.concat( [part1, part2.subarray( 0, 12 )] );
		return { capabilities, mariadbCapabilities: isMariadb ? extended : 0, nonce, plugin };
	}

	/**
	 * The first 32 bytes of the answer to the greeting (alone: the TLS request).
	 */
	private _greetingStart( capabilities: number, mariadbCapabilities: number ): PacketWriter {
		return new PacketWriter( )
			.u32( capabilities )
			.u32( MAX_ALLOWED_PACKET )
			.u8( this._options.charset )
			.zeros( 19 )
			.u32( mariadbCapabilities );
	}

	/**
	 * Switches the socket to TLS, verified: the chain (system authorities, or ca) and the
	 * host name or address. Throws when the verification fails.
	 */
	private async _startTls( ): Promise<void> {
		const o = this._options;
		const plain = this._socket;
		plain.removeAllListeners( "data" );

		// SNI only for a name, never for an address
		const servername = isIP( o.host ) ? undefined : o.host;
		const secure = tlsConnect( { socket: plain, host: o.host, servername, ca: o.ca ?? undefined, rejectUnauthorized: true, minVersion: "TLSv1.2" } );

		await new Promise<void>( ( resolve, reject ) => {
			secure.once( "secureConnect", resolve );
			secure.once( "error", reject );
		} );

		this._attach( secure );
	}

	/**
	 * Answers the server until it accepts or refuses: method switch, fast or full
	 * authentication of caching_sha2_password. Throws when refused.
	 */
	private async _authenticate( firstPlugin: string, firstNonce: Buffer ): Promise<void> {
		const o = this._options;
		let plugin = firstPlugin;
		let nonce = firstNonce;
		let awaitingKey = false;

		for( ; ; ) {
			const p = await this._read( );

			switch( p[0] ) {
				// accepted: returns
				case OK: {
					return;
				}
				// refused: throws
				case ERR: {
					throw readError( p );
				}
				// another method, with its nonce: answered, then the loop goes on
				case EOF: {
					const r = new PacketReader( p );
					r.skip( 1 );
					plugin = r.nulString( );
					nonce = trimNul( r.rest( ) );
					this._write( new PacketWriter( ).bytes( scramble( plugin, o.password, nonce ) ) );
					break;
				}
				// caching_sha2_password: fast path, full authentication, or the public key
				case MORE_DATA: {
					if( awaitingKey ) {
						awaitingKey = false;
						const pem = p.subarray( 1 ).toString( "ascii" );
						this._write( new PacketWriter( ).bytes( rsaEncrypt( o.password, nonce, pem ) ) );
						break;
					}

					// fast path: the OK packet follows
					if( p[1] === FAST_AUTH_OK ) {
						break;
					}

					// throws on anything but a request of the full password
					if( p[1] !== FULL_AUTH ) {
						throw new MysqlError( "unexpected authentication packet", "28000", 0 );
					}

					// the full password: in clear over TLS, otherwise the public key of the
					// server, asked only on a real loopback connection; throws otherwise
					if( o.tls ) {
						this._write( new PacketWriter( ).nulString( o.password ) );
						break;
					}

					const remote = ( this._socket.remoteAddress ?? "" ).replace( /^::ffff:/, "" );
					if( !isLoopback( remote ) ) {
						throw new MysqlError( "full authentication without TLS is refused outside a loopback address", "28000", 0 );
					}

					awaitingKey = true;
					this._write( new PacketWriter( ).u8( REQUEST_PUBLIC_KEY ) );
					break;
				}
				default: {
					throw new MysqlError( "unexpected authentication packet", "28000", 0 );
				}
			}
		}
	}

	// ### Prepared statements ##################################################
	// called inside a command only (see run)

	/**
	 * The prepared statement of the text: from the cache (the most recently used goes to
	 * the end), or prepared now, the least recently used closed above
	 * STATEMENT_CACHE_SIZE. Throws on an error of the server (syntax...).
	 */
	private async _statement( text: string ): Promise<Statement> {
		// from the cache
		const cached = this._statements.get( text );
		if( cached ) {
			this._statements.delete( text );
			this._statements.set( text, cached );
			return cached;
		}

		// prepared now; the oldest closed when the cache is full (no command uses it:
		// they run one at a time)
		const statement = await this._prepare( text );
		if( this._statements.size >= STATEMENT_CACHE_SIZE ) {
			const [oldestText, oldest] = this._statements.entries( ).next( ).value;
			this._statements.delete( oldestText );
			this._command( new PacketWriter( ).u8( COM_STMT_CLOSE ).u32( oldest.id ) );
		}

		this._statements.set( text, statement );
		return statement;
	}

	/**
	 * Prepares a statement. Throws on an error of the server (syntax...).
	 */
	private async _prepare( text: string ): Promise<Statement> {
		this._command( new PacketWriter( ).u8( COM_STMT_PREPARE ).bytes( Buffer.from( text, "utf-8" ) ) );

		// its id and its counts, then the definitions of its parameters and columns
		const r = new PacketReader( await this._expectAnswer( ) );
		r.skip( 1 );
		const id = r.u32( );
		const columnCount = r.u16( );
		const paramCount = r.u16( );

		for( let i = 0; i < paramCount + columnCount; i++ ) {
			await this._read( );
		}

		return { id, paramCount };
	}

	/**
	 * Runs a prepared statement with its parameters. Throws on a wrong number of
	 * parameters, an error of the server, or a second result set.
	 */
	private async _execute( statement: Statement, params: readonly unknown[] ): Promise<Execution> {
		// throws on a wrong number of parameters
		if( params.length !== statement.paramCount ) {
			throw new MysqlError( `${statement.paramCount} parameters expected, ${params.length} given`, "HY000", 0 );
		}

		// the command: the statement, no cursor, one iteration, the parameters
		const w = new PacketWriter( ).u8( COM_STMT_EXECUTE ).u32( statement.id ).u8( 0 ).u32( 1 );
		if( params.length > 0 ) {
			writeParams( w, params, this._options.values.zone );
		}

		this._command( w );

		// no result set: what changed
		const first = await this._expectAnswer( );
		if( first[0] === OK ) {
			const ok = readOk( first );
			return { rows: [], affected: ok.affected, insertId: ok.insertId };
		}

		// a result set: its columns, then its rows
		const columnCount = new PacketReader( first ).lenenc( );
		const columns: Column[] = [];
		for( let i = 0; i < columnCount; i++ ) {
			columns.push( this._readColumn( await this._read( ) ) );
		}

		const rows = await this._readRows( columns );
		return { rows, affected: rows.length, insertId: 0 };
	}

	// ### Results ##############################################################

	/**
	 * The definition of a column: its name, type, flags, character set, display length,
	 * and its MariaDB format.
	 */
	private _readColumn( p: Buffer ): Column {
		const r = new PacketReader( p );

		// catalog, schema, table, original table, name, original name
		r.lenencBytes( );
		r.lenencBytes( );
		r.lenencBytes( );
		r.lenencBytes( );
		const name = r.lenencString( );
		r.lenencBytes( );

		// MariaDB: pairs of a key and a value; key 0 is the type name of a column the
		// protocol cannot say ("uuid", "point"), key 1 the format of a text ("json")
		let format: string = null;
		if( this._extendedTypes ) {
			const ext = new PacketReader( r.lenencBytes( ) ?? Buffer.alloc( 0 ) );
			while( !ext.atEnd ) {
				const key = ext.u8( );
				const value = ext.lenencString( );
				if( key === EXTENDED_FORMAT ) {
					format = value;
				}
			}
		}

		// the fixed fields
		r.lenenc( );
		const charset = r.u16( );
		const length = r.u32( );
		const type = r.u8( );
		const flags = r.u16( );
		return { name, type, flags, charset, length, format };
	}

	/**
	 * The rows of a binary result set, until its end. Throws on a second result set.
	 */
	private async _readRows( columns: Column[] ): Promise<Row[]> {
		const rows: Row[] = [];
		const bitmapBytes = Math.floor( ( columns.length + 7 + 2 ) / 8 );

		for( ; ; ) {
			const p = await this._read( );

			// the end: throws when another result set follows
			if( p[0] === EOF && p.length < MAX_PACKET ) {
				if( readOk( p ).status & SERVER_MORE_RESULTS_EXISTS ) {
					throw new MysqlError( "multiple result sets are refused", "0A000", 0 );
				}

				return rows;
			}

			if( p[0] === ERR ) {
				throw readError( p );
			}

			// a row: header, NULL bitmap (offset 2), then the values that are not NULL
			const r = new PacketReader( p );
			r.skip( 1 );
			const bitmap = r.bytes( bitmapBytes );
			const row: Row = {};

			columns.forEach( ( c, i ) => {
				const bit = i + 2;
				const isNull = ( bitmap[bit >> 3] & ( 1 << ( bit & 7 ) ) ) !== 0;
				row[c.name] = isNull ? null : readValue( r, c, this._options.values );
			} );

			rows.push( row );
		}
	}

	/**
	 * Reads a text result set to its end and throws it away (an unexpected one, after
	 * COM_QUERY).
	 */
	private async _skipRows( first: Buffer ): Promise<void> {
		const columnCount = new PacketReader( first ).lenenc( );
		for( let i = 0; i < columnCount; i++ ) {
			await this._read( );
		}

		for( ; ; ) {
			const p = await this._read( );
			if( p[0] === EOF && p.length < MAX_PACKET ) {
				return;
			}

			if( p[0] === ERR ) {
				throw readError( p );
			}
		}
	}

	// ### Packets ##############################################################

	/**
	 * Uses the socket: its data, its error, its end.
	 */
	private _attach( socket: Socket ) {
		this._socket = socket;
		socket.on( "data", chunk => this._receive( chunk ) );
		socket.on( "error", e => this._fail( socketError( e ) ) );
		socket.on( "close", ( ) => this._fail( new MysqlError( "connection closed", "CONNECTION_CLOSED", 0 ) ) );
	}

	/**
	 * Cuts the received bytes into payloads, joining those of MAX_PACKET bytes and more.
	 * A packet split over several chunks is joined once, when it is whole: joining at
	 * each chunk would copy again everything received before (a few hundred ms for 8 MB
	 * in TLS records of 16 KB).
	 */
	private _receive( chunk: Buffer ) {
		// ignored once the connection is lost or closed
		if( this._error ) {
			return;
		}

		// the bytes to cut: the chunk itself (the usual case), or once whole, the packet
		// it ends joined to the chunks before
		let data = chunk;
		if( this._pending.length > 0 ) {
			this._pending.push( chunk );
			this._pendingBytes += chunk.length;
			if( this._pendingBytes < this._pendingNeeded ) {
				return;
			}

			data = Buffer.concat( this._pending, this._pendingBytes );
			this._pending = [];
		}

		// every whole packet: length (3 bytes), sequence id, payload
		let offset = 0;

		for( ; ; ) {
			const left = data.length - offset;
			const length = left >= 4 ? data.readUIntLE( offset, 3 ) : 0;
			const isWhole = left >= 4 && left >= 4 + length;
			if( !isWhole ) {
				break;
			}

			this._seq = ( data[offset + 3] + 1 ) & 0xff;
			const payload = data.subarray( offset + 4, offset + 4 + length );
			offset += 4 + length;

			// closes the connection when the payload, its parts joined, goes beyond
			// MAX_ALLOWED_PACKET: a server cannot make it keep more
			this._partialBytes += length;
			if( this._partialBytes > MAX_ALLOWED_PACKET ) {
				this._abort( new MysqlError( `payload larger than ${MAX_ALLOWED_PACKET} bytes refused`, "PACKET_TOO_LARGE", 0 ) );
				return;
			}

			// a full packet: a part, the payload goes on in the next one
			if( length === MAX_PACKET ) {
				this._partial.push( payload );
				continue;
			}

			const whole = this._partial.length ? Buffer.concat( [...this._partial, payload] ) : payload;
			this._partial = [];
			this._partialBytes = 0;
			this._deliver( whole );
		}

		// the start of the next packet, kept until it is whole: its header first, then
		// its 4 + length bytes once the header is known
		const rest = data.length - offset;
		if( rest > 0 ) {
			this._pending = [data.subarray( offset )];
			this._pendingBytes = rest;
			this._pendingNeeded = rest >= 4 ? 4 + data.readUIntLE( offset, 3 ) : 4;
		}
	}

	/**
	 * Gives a payload to the first reader waiting, or keeps it.
	 */
	private _deliver( payload: Buffer ) {
		const waiter = this._waiters.shift( );
		if( waiter ) {
			waiter.resolve( payload );
		}
		else {
			this._packets.push( payload );
		}
	}

	/**
	 * The next payload; throws once the connection is lost.
	 */
	private _read( ): Promise<Buffer> {
		const next = this._packets.shift( );
		if( next ) {
			return Promise.resolve( next );
		}

		if( this._error ) {
			return Promise.reject( this._error );
		}

		return new Promise( ( resolve, reject ) => this._waiters.push( { resolve, reject } ) );
	}

	/**
	 * The next payload, an ERR packet thrown as a MysqlError.
	 */
	private async _expectAnswer( ): Promise<Buffer> {
		const p = await this._read( );
		if( p[0] === ERR ) {
			throw readError( p );
		}

		return p;
	}

	/**
	 * Writes a command: a new sequence starts at 0.
	 */
	private _command( w: PacketWriter ) {
		this._seq = 0;
		this._write( w );
	}

	/**
	 * Writes a payload, split into packets of MAX_PACKET bytes at most (an exact multiple
	 * ends with an empty packet). Throws once the connection is lost.
	 */
	private _write( w: PacketWriter ) {
		if( this._error ) {
			throw this._error;
		}

		const payload = w.toBuffer( );
		let offset = 0;

		for( ; ; ) {
			const length = Math.min( MAX_PACKET, payload.length - offset );
			const header = Buffer.alloc( 4 );
			header.writeUIntLE( length, 0, 3 );
			header[3] = this._seq;
			this._seq = ( this._seq + 1 ) & 0xff;

			this._socket.write( Buffer.concat( [header, payload.subarray( offset, offset + length )] ) );
			offset += length;

			if( length < MAX_PACKET ) {
				return;
			}
		}
	}

	/**
	 * Runs fn after the commands already started; throws what fn throws. Any error but
	 * one of the server closes the connection.
	 */
	private _serialize<T>( fn: ( ) => Promise<T> ): Promise<T> {
		// an ERR packet ends its command: the connection stays in step with the server;
		// any other error may leave packets unread (a value refused in the middle of a
		// row, a second result set...): the connection is closed, the pool drops it
		const run = this._chain.then( fn, fn ).catch( ( e: Error ) => {
			if( !isServerError( e ) ) {
				this._abort( e );
			}

			throw e;
		} );

		this._chain = run.catch( ( ) => { } );
		return run;
	}

	/**
	 * The connection is lost: every reader waiting fails, and every later command.
	 */
	private _fail( e: Error ) {
		this._error ??= e;
		for( const waiter of this._waiters.splice( 0 ) ) {
			waiter.reject( this._error );
		}

		// the bytes of a packet not yet whole are useless now
		this._pending = [];
		this._partial = [];
		this._partialBytes = 0;
	}

	/**
	 * Closes the connection on an error of this side: every reader fails, and every
	 * later command; the socket is destroyed.
	 */
	private _abort( e: Error ) {
		this._fail( e );
		this._socket?.destroy( );
	}
}

// ### Answers ##################################################################

/**
 * What an OK packet (or the EOF that ends a result set) says.
 */
function readOk( p: Buffer ): { affected: number, insertId: number, status: number } {
	const r = new PacketReader( p );
	r.skip( 1 );
	const affected = r.lenenc( );
	const insertId = r.lenenc( );
	const status = r.atEnd ? 0 : r.u16( );
	return { affected, insertId, status };
}

/**
 * The error of an ERR packet: its number, its SQLSTATE, its message.
 */
function readError( p: Buffer ): MysqlError {
	const r = new PacketReader( p );
	r.skip( 1 );
	const errno = r.u16( );

	// "#" then the SQLSTATE, then the message
	let sqlState = "HY000";
	if( r.peek( ) === 0x23 ) {
		r.skip( 1 );
		sqlState = r.bytes( 5 ).toString( "ascii" );
	}

	const message = r.rest( ).toString( "utf-8" );
	return new MysqlError( message, sqlState, errno );
}

/**
 * True for an error sent by the server (an ERR packet): it always carries a MySQL
 * number, the errors made by this client carry 0.
 */
function isServerError( e: Error ): boolean {
	return e instanceof MysqlError && e.errno > 0;
}

/**
 * The error of a lost socket, with the code of Node (ECONNRESET...) for isInfraError.
 */
function socketError( e: Error ): MysqlError {
	const code = ( e as { code?: string } ).code ?? "CONNECTION_CLOSED";
	const error = new MysqlError( e.message, code, 0 );
	error.cause = e;
	return error;
}

/**
 * The bytes without their last NUL, if any.
 */
function trimNul( b: Buffer ): Buffer {
	return b.length && b[b.length - 1] === 0 ? b.subarray( 0, -1 ) : b;
}

// ### Authentication ###########################################################

/**
 * The first proof of the password for the method. Throws for a method z4js refuses.
 */
function scramble( plugin: string, password: string, nonce: Buffer ): Buffer {
	// no password: an empty proof
	if( !password ) {
		return Buffer.alloc( 0 );
	}

	switch( plugin ) {
		case "mysql_native_password": {
			return nativeScramble( password, nonce );
		}
		case "caching_sha2_password": {
			return sha2Scramble( password, nonce );
		}
	}

	throw new MysqlError( `authentication method ${plugin} is refused`, "28000", 0 );
}

/**
 * The digest of the parts.
 */
function hash( algorithm: string, ...parts: Buffer[] ): Buffer {
	const h = createHash( algorithm );
	for( const p of parts ) {
		h.update( p );
	}

	return h.digest( );
}

/**
 * a XOR b, byte by byte (same length).
 */
function xor( a: Buffer, b: Buffer ): Buffer {
	return Buffer.from( a.map( ( v, i ) => v ^ b[i] ) );
}

/**
 * mysql_native_password: SHA1( password ) XOR SHA1( nonce + SHA1( SHA1( password ) ) ).
 */
function nativeScramble( password: string, nonce: Buffer ): Buffer {
	const stage1 = hash( "sha1", Buffer.from( password, "utf-8" ) );
	const stage2 = hash( "sha1", stage1 );
	return xor( stage1, hash( "sha1", nonce, stage2 ) );
}

/**
 * caching_sha2_password: SHA256( password ) XOR SHA256( SHA256( SHA256( password ) ) +
 * nonce ).
 */
function sha2Scramble( password: string, nonce: Buffer ): Buffer {
	const stage1 = hash( "sha256", Buffer.from( password, "utf-8" ) );
	const stage2 = hash( "sha256", stage1 );
	return xor( stage1, hash( "sha256", stage2, nonce ) );
}

/**
 * The full password for caching_sha2_password without TLS: password + NUL, XOR the
 * nonce (repeated), encrypted with the public key of the server (RSA-OAEP, SHA-1).
 */
function rsaEncrypt( password: string, nonce: Buffer, pem: string ): Buffer {
	const clear = Buffer.from( password + "\0", "utf-8" );
	const mixed = Buffer.from( clear.map( ( v, i ) => v ^ nonce[i % nonce.length] ) );
	return publicEncrypt( { key: pem, padding: cryptoConstants.RSA_PKCS1_OAEP_PADDING }, mixed );
}
