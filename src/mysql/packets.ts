/**
 *     _____ __
 *    |__   /  / _
 *      /  /  /_| |_
 *     /  /\____   _|
 *    /_____|   |_|
 *
 * @file mysql/packets.ts
 * @author Etienne Cochard
 *
 * @copyright (c) 2026 R-libre ingenierie
 *
 * Use of this source code is governed by an MIT-style license
 * that can be found in the LICENSE file or at https://opensource.org/licenses/MIT.
 **/

// The payload of the packets of the MySQL protocol: integers in little endian, strings
// ended by a NUL, and the "length encoded" integers and strings of the protocol (one
// byte below 0xfb, else a marker then 2, 3 or 8 bytes; 0xfb is NULL in a text row).

// the markers of the length encoded integers
const LENENC_NULL = 0xfb;
const LENENC_2 = 0xfc;
const LENENC_3 = 0xfd;
const LENENC_8 = 0xfe;

/**
 * Reads the payload of a packet, from its start.
 */
export class PacketReader {
	private _offset = 0;	// position of the next byte

	/**
	 * A reader of the payload.
	 */
	constructor( readonly buffer: Buffer ) {
	}

	/**
	 * True once every byte is read.
	 */
	get atEnd( ): boolean {
		return this._offset >= this.buffer.length;
	}

	/**
	 * The next byte, not read.
	 */
	peek( ): number {
		return this.buffer[this._offset];
	}

	/**
	 * One byte.
	 */
	u8( ): number {
		const v = this.buffer.readUInt8( this._offset );
		this._offset += 1;
		return v;
	}

	/**
	 * Two bytes, unsigned.
	 */
	u16( ): number {
		const v = this.buffer.readUInt16LE( this._offset );
		this._offset += 2;
		return v;
	}

	/**
	 * Three bytes, unsigned.
	 */
	u24( ): number {
		const v = this.buffer.readUIntLE( this._offset, 3 );
		this._offset += 3;
		return v;
	}

	/**
	 * Four bytes, unsigned.
	 */
	u32( ): number {
		const v = this.buffer.readUInt32LE( this._offset );
		this._offset += 4;
		return v;
	}

	/**
	 * Eight bytes, as a bigint, signed or not.
	 */
	u64( signed = false ): bigint {
		const v = signed ? this.buffer.readBigInt64LE( this._offset ) : this.buffer.readBigUInt64LE( this._offset );
		this._offset += 8;
		return v;
	}

	/**
	 * n raw bytes.
	 */
	bytes( n: number ): Buffer {
		const v = this.buffer.subarray( this._offset, this._offset + n );
		this._offset += n;
		return v;
	}

	/**
	 * Skips n bytes.
	 */
	skip( n: number ): void {
		this._offset += n;
	}

	/**
	 * Every byte left.
	 */
	rest( ): Buffer {
		return this.bytes( this.buffer.length - this._offset );
	}

	/**
	 * A string ended by a NUL (the NUL is read too); up to the end without NUL.
	 */
	nulString( encoding: BufferEncoding = "utf-8" ): string {
		const end = this.buffer.indexOf( 0, this._offset );
		const stop = end === -1 ? this.buffer.length : end;
		const v = this.buffer.toString( encoding, this._offset, stop );
		this._offset = stop + 1;
		return v;
	}

	/**
	 * A length encoded integer; null for the NULL marker. Throws above
	 * Number.MAX_SAFE_INTEGER.
	 */
	lenenc( ): number {
		const first = this.u8( );

		switch( first ) {
			case LENENC_NULL: {
				return null;
			}
			case LENENC_2: {
				return this.u16( );
			}
			case LENENC_3: {
				return this.u24( );
			}
			case LENENC_8: {
				return safeNumber( this.u64( ) );
			}
			default: {
				return first;
			}
		}
	}

	/**
	 * Length encoded bytes; null for the NULL marker.
	 */
	lenencBytes( ): Buffer {
		const length = this.lenenc( );
		return length === null ? null : this.bytes( length );
	}

	/**
	 * A length encoded UTF-8 string; null for the NULL marker.
	 */
	lenencString( ): string {
		const bytes = this.lenencBytes( );
		return bytes === null ? null : bytes.toString( "utf-8" );
	}
}

// A list of small buffers joined once at the end: measured on 2026-12-16, about 5 µs
// for 10 parameters, 4 % of a query on loopback and under 1 % over a network; a
// contiguous growing buffer was judged not worth its code (design/drivers.md).

/**
 * Builds the payload of a packet.
 */
export class PacketWriter {
	private readonly _parts: Buffer[] = [];		// the bytes, in order

	/**
	 * One byte.
	 */
	u8( v: number ): this {
		return this.bytes( Buffer.from( [v & 0xff] ) );
	}

	/**
	 * Two bytes.
	 */
	u16( v: number ): this {
		const b = Buffer.alloc( 2 );
		b.writeUInt16LE( v );
		return this.bytes( b );
	}

	/**
	 * Four bytes.
	 */
	u32( v: number ): this {
		const b = Buffer.alloc( 4 );
		b.writeUInt32LE( v >>> 0 );
		return this.bytes( b );
	}

	/**
	 * Eight bytes, signed.
	 */
	i64( v: bigint ): this {
		const b = Buffer.alloc( 8 );
		b.writeBigInt64LE( v );
		return this.bytes( b );
	}

	/**
	 * A double, eight bytes.
	 */
	double( v: number ): this {
		const b = Buffer.alloc( 8 );
		b.writeDoubleLE( v );
		return this.bytes( b );
	}

	/**
	 * n zero bytes.
	 */
	zeros( n: number ): this {
		return this.bytes( Buffer.alloc( n ) );
	}

	/**
	 * Raw bytes.
	 */
	bytes( b: Buffer | Uint8Array ): this {
		this._parts.push( Buffer.from( b.buffer, b.byteOffset, b.byteLength ) );
		return this;
	}

	/**
	 * A UTF-8 string ended by a NUL.
	 */
	nulString( s: string ): this {
		return this.bytes( Buffer.from( s + "\0", "utf-8" ) );
	}

	/**
	 * A length encoded integer.
	 */
	lenenc( v: number ): this {
		if( v < LENENC_NULL ) {
			return this.u8( v );
		}

		if( v < 0x10000 ) {
			return this.u8( LENENC_2 ).u16( v );
		}

		if( v < 0x1000000 ) {
			const b = Buffer.alloc( 3 );
			b.writeUIntLE( v, 0, 3 );
			return this.u8( LENENC_3 ).bytes( b );
		}

		return this.u8( LENENC_8 ).i64( BigInt( v ) );
	}

	/**
	 * Length encoded bytes.
	 */
	lenencBytes( b: Buffer | Uint8Array ): this {
		return this.lenenc( b.byteLength ).bytes( b );
	}

	/**
	 * The payload.
	 */
	toBuffer( ): Buffer {
		return Buffer.concat( this._parts );
	}
}

/**
 * The bigint as a number; throws above Number.MAX_SAFE_INTEGER (precision would be lost).
 */
export function safeNumber( v: bigint ): number {
	const isSafe = v <= BigInt( Number.MAX_SAFE_INTEGER ) && v >= BigInt( Number.MIN_SAFE_INTEGER );
	if( !isSafe ) {
		throw new RangeError( "mysql: integer beyond Number.MAX_SAFE_INTEGER" );
	}

	return Number( v );
}
