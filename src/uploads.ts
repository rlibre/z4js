/**
 *     _____ __
 *    |__   /  / _
 *      /  /  /_| |_
 *     /  /\____   _|
 *    /_____|   |_|
 *
 * @file uploads.ts
 * @author Etienne Cochard
 *
 * @copyright (c) 2026 R-libre ingenierie
 *
 * Use of this source code is governed by an MIT-style license
 * that can be found in the LICENSE file or at https://opensource.org/licenses/MIT.
 **/

// Files sent with a request (multipart/form-data), read by ctx.filesOf, after the
// need of the route (checked before reading a byte):
//
//   const files = await ctx.filesOf( { data: { maxBytes: 1_000_000, types: ["text/csv"] } } );
//   const comment = ctx.bodyValue( "comment" );                    // the text fields: the body
//   await files.data.keep( join( config.data, "imports", files.data.id ) );
//
// Refused by default:
// - a file field that is not declared, a second file in a field: 400
// - a declared file missing (unless required: false): 400
// - a file larger than its maxBytes, too many text fields, a text field too long: 413
// - a type not in types (the type given by the client, a hint only): 415
//
// A file is streamed to the upload folder (config uploads.folder, a temporary folder
// by default) under a random name, mode 600: never kept whole in memory, never named
// by the client. The name given by the client is only an information (file.name).
// Every file not kept (keep) is deleted once the answer is sent or the request aborted.

import { randomUUID } from "node:crypto";
import { createWriteStream, existsSync } from "node:fs";
import { copyFile, mkdir, rename, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { pipeline } from "node:stream/promises";
import Busboy from "@fastify/busboy";
import type { Request, Response } from "express";
import { HttpError } from "./http-error";
import { errorCode } from "./tools";

// text fields of a multipart body, and the longest one in bytes
const DEFAULT_FIELDS = 20;
const DEFAULT_FIELD_BYTES = 64 * 1024;

// longest file name kept as an information
const MAX_NAME = 255;

// key of the upload folder in the Express application (set by serve)
export const UPLOAD_FOLDER = "z4js.uploads";

/**
 * The folder used when the configuration gives none.
 */
export function defaultUploadFolder( ): string {
	return join( tmpdir( ), "z4js-uploads" );
}

/**
 * What a request accepts for one file field.
 */
export interface FileSpec {
	maxBytes: number;			// largest size accepted, bytes
	types?: readonly string[];	// content types accepted (given by the client), any if absent
	required?: boolean;			// default true
}

/**
 * Limits of the text fields of a multipart body.
 */
export interface FilesOptions {
	fields?: number;		// text fields accepted (default 20)
	fieldBytes?: number;	// longest text field, bytes (default 64 KB)
}

/**
 * A file received with the request, deleted at the end of it unless kept.
 */
export class UploadedFile {
	private _path: string;		// in the upload folder, then dest once kept
	private _kept = false;		// moved by keep: not deleted at the end of the request

	/**
	 * A file written under path. id: its random name, name: the cleaned name given by
	 * the client (an information only), type: the content type given by the client,
	 * size: in bytes.
	 */
	constructor( readonly id: string, readonly name: string, readonly type: string, readonly size: number, path: string ) {
		this._path = path;
	}

	/**
	 * Where the file is now.
	 */
	get path( ): string {
		return this._path;
	}

	/**
	 * True once kept.
	 */
	get kept( ): boolean {
		return this._kept;
	}

	/**
	 * Moves the file to dest (copied if dest is on another disk): it is not deleted at
	 * the end of the request any more. Throws if already kept, or if dest exists.
	 */
	async keep( dest: string ) {
		// throws if already kept, or for an existing dest
		if( this._kept ) {
			throw new Error( "upload: the file is already kept" );
		}

		if( existsSync( dest ) ) {
			throw new Error( "upload: the destination already exists" );
		}

		// renamed into the folder of dest, created if needed; copied then deleted when
		// dest is on another disk (EXDEV), throws for any other error
		await mkdir( dirname( dest ), { recursive: true } );

		try {
			await rename( this._path, dest );
		}
		catch( e ) {
			const isOtherDisk = errorCode( e ) === "EXDEV";
			if( !isOtherDisk ) {
				throw e;
			}

			await copyFile( this._path, dest );
			await unlink( this._path );
		}

		// from now on, the file is the one at dest
		this._path = dest;
		this._kept = true;
	}
}

/**
 * "C:\fakepath\report.csv" -> "report.csv": no path, no control character, bounded.
 */
function cleanName( name: string ): string {
	// the last part of the path, Windows separators included
	const slashed = ( name ?? "" ).replace( /\\/g, "/" );
	const base = basename( slashed );

	// without control characters, trimmed, bounded
	const printable = base.replace( /[\x00-\x1f\x7f]/g, "" );
	return printable.trim( ).slice( 0, MAX_NAME );
}

/**
 * Reads the multipart body of the request: the files to the upload folder, the text
 * fields to req.body. Throws an HttpError at the first refusal (see the header).
 */
export async function receiveFiles( req: Request, res: Response, spec: Record<string, FileSpec>,
	options: FilesOptions = {} ): Promise<Record<string, UploadedFile>> {

	// throws a 400 for a body that is not multipart
	if( !req.is( "multipart/form-data" ) ) {
		throw new HttpError( 400, "multipart/form-data expected" );
	}

	// the upload folder, created if needed (owner only)
	const folder: string = req.app.get( UPLOAD_FOLDER ) ?? defaultUploadFolder( );
	await mkdir( folder, { recursive: true, mode: 0o700 } );

	// what is received: the files by field, the paths written, the text fields
	const fields = options.fields ?? DEFAULT_FIELDS;
	const files: Record<string, UploadedFile> = {};
	const written: string[] = [];
	const body: Record<string, string> = Object.create( null );

	// at the end of the request, every file written here goes away: a kept one was
	// moved already, its old path no longer exists (the error is ignored)
	res.once( "close", ( ) => {
		for( const path of written ) {
			unlink( path ).catch( ( ) => { } );
		}
	} );

	// the largest file accepted, the limit given to the parser: each file is then
	// checked against its own maxBytes
	const maxBytes = Math.max( 0, ...Object.values( spec ).map( s => s.maxBytes ) );

	// reads the body: rejects with an HttpError at the first refusal
	await new Promise<void>( ( resolve, reject ) => {
		// the parser, bounded by the spec and the options
		const fileFields = Object.keys( spec ).length;
		const busboy = Busboy( {
			headers: req.headers as { "content-type": string },
			limits: {
				files: fileFields,
				fields,
				parts: fileFields + fields,
				fieldSize: options.fieldBytes ?? DEFAULT_FIELD_BYTES,
				// one more byte: a file exactly at its limit is not cut
				fileSize: maxBytes + 1,
			},
		} );

		// the files being written, and the first refusal
		const writes: Promise<void>[] = [];
		let failed = false;

		// stops reading at the first refusal: the connection is closed after the answer
		// (the rest of the body is not read)
		const fail = ( e: HttpError ) => {
			if( !failed ) {
				failed = true;
				res.setHeader( "Connection", "close" );
				req.unpipe( busboy );
				reject( e );
			}
		};

		// a file: drained and refused for a field not declared or already received
		// (400), or a type not accepted (415); otherwise streamed to the upload folder
		busboy.on( "file", ( field, stream, filename, _encoding, mimeType ) => {
			const fs = Object.hasOwn( spec, field ) ? spec[field] : null;
			const isUnexpected = failed || !fs || Object.hasOwn( files, field );
			if( isUnexpected ) {
				stream.resume( );
				return fail( new HttpError( 400, `Unexpected file "${field}"` ) );
			}

			const isRefusedType = fs.types && !fs.types.includes( mimeType );
			if( isRefusedType ) {
				stream.resume( );
				return fail( new HttpError( 415, `Unsupported type for "${field}"` ) );
			}

			// a random name in the upload folder, deleted at the end of the request
			const id = randomUUID( );
			const path = join( folder, id );
			written.push( path );

			// counted while it flows: above its maxBytes, the stream is destroyed, the
			// pipeline fails, which closes the file being written
			let size = 0;
			stream.on( "data", ( chunk: Buffer ) => {
				size += chunk.length;
				const isTooLarge = size > fs.maxBytes;
				if( isTooLarge ) {
					stream.destroy( new Error( "too large" ) );
				}
			} );

			// written (a new file, owner only): received unless the body failed meanwhile,
			// a 413 if the pipeline fails
			const output = createWriteStream( path, { flags: "wx", mode: 0o600 } );
			const writing = pipeline( stream, output ).then(
				( ) => {
					if( !failed ) {
						files[field] = new UploadedFile( id, cleanName( filename ), mimeType, size, path );
					}
				},
				( ) => {
					fail( new HttpError( 413, `File too large for "${field}"` ) );
				}
			);
			writes.push( writing );
		} );

		// a text field: into the body; a 413 if cut by fieldBytes
		busboy.on( "field", ( name, value, _nameTruncated, valueTruncated ) => {
			if( valueTruncated ) {
				return fail( new HttpError( 413, `Value too long for "${name}"` ) );
			}

			body[name] = value;
		} );

		// too many files, text fields or parts: 413
		const tooMany = ( ) => {
			fail( new HttpError( 413, "Too many parts" ) );
		};

		busboy.on( "filesLimit", tooMany );
		busboy.on( "fieldsLimit", tooMany );
		busboy.on( "partsLimit", tooMany );

		// a body the parser cannot read: 400
		busboy.on( "error", ( ) => {
			fail( new HttpError( 400, "Invalid multipart body" ) );
		} );

		// the end of the body: once every file is written, resolves unless refused
		// meanwhile; a 400 for a declared file missing (unless required: false)
		busboy.on( "finish", ( ) => {
			Promise.all( writes ).then( ( ) => {
				if( failed ) {
					return;
				}

				for( const [field, fs] of Object.entries( spec ) ) {
					const isMissing = fs.required !== false && !Object.hasOwn( files, field );
					if( isMissing ) {
						return fail( new HttpError( 400, `Expected "${field}" file` ) );
					}
				}

				resolve( );
			} );
		} );

		// starts reading the body
		req.pipe( busboy );
	} );

	// the text fields become the body, read by bodyValue
	req.body = body;
	return files;
}
