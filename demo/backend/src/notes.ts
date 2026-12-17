// The notes API, behind the session guard of the /api group.
//
//   GET    /api/notes/all          notes/read
//   GET    /api/notes/item/:id     notes/read
//   POST   /api/notes/create       notes/create   { title, text }
//   POST   /api/notes/import       notes/create   a text file (multipart, field "file"): one note,
//                                                 titled by the name of the file
//   DELETE /api/notes/item/:id     notes/delete   + step-up (identity confirmed recently)
//   GET    /api/notes/stats        notes/read     words counted by the "stats" worker
//   POST   /api/notes/recount      notes/read     the same, slowly, as a task: 202 { task },
//                                                 its progress comes on /api/tasks
//   GET    /api/me                 any user

import { readFile } from "node:fs/promises";
import { Auth, EndPoints, HttpError, Workers } from "@r-libre/z4js";
import type { Ctx, Identity, WorkerHandle } from "@r-libre/z4js";
import { live } from "./live";
import { notesModel } from "./models";
import type { Note, NoteHead } from "./models";
import { tasks } from "./tasks";

// limits of a note, as the client is told (characters)
const TITLE_MAX = 100;
const TEXT_MAX = 10_000;

// a text file: at most 4 bytes per character in UTF-8
const IMPORT_MAX_BYTES = TEXT_MAX * 4;

/**
 * The words counted by the "stats" worker.
 */
interface Stats {
	notes: number;	// count of notes
	words: number;	// count of words in all of them
	by: string;		// id of the worker thread that counted
}

/**
 * The routes of the notes (see the header).
 */
export class NotesEP extends EndPoints {
	/**
	 * Declares the routes and their rights.
	 */
	constructor( ) {
		super( );

		this.get( "/all", this.on_all, { need: "notes/read" } );
		this.get( "/item/:id", this.on_item, { need: "notes/read" } );
		this.post( "/create", this.on_create, { need: "notes/create" } );
		this.post( "/import", this.on_import, { need: "notes/create" } );
		this.del( "/item/:id", this.on_delete, { need: "notes/delete", filter: Auth.stepUp } );
		this.get( "/stats", this.on_stats, { need: "notes/read" } );
		this.post( "/recount", this.on_recount, { need: "notes/read" } );
	}

	/**
	 * Every note, the newest first, without its text.
	 */
	async on_all( ctx: Ctx<NoteHead[]> ) {
		ctx.json( await notesModel.list( ) );
	}

	/**
	 * A whole note.
	 */
	async on_item( ctx: Ctx<Note> ) {
		// throws 404 for an unknown note
		const id = ctx.paramValue( "id", "uuid" );
		const note = await notesModel.get( id );
		if( !note ) {
			throw new HttpError( 404, "unknown note" );
		}

		ctx.json( note );
	}

	/**
	 * Creates a note, answers its id.
	 */
	async on_create( ctx: Ctx<{ id: string }> ) {
		// the values, refused when too long
		const title = ctx.bodyValue( "title", "string", { maxlength: TITLE_MAX, trim: true } );
		const text = ctx.bodyValue( "text", "string", { maxlength: TEXT_MAX } );

		// stored, then its id
		const id = await this._addNote( ctx, title, text );
		ctx.status( 201 ).json( { id } );
	}

	/**
	 * a text file becomes a note: the file is deleted at the end of the request (not kept)
	 */
	async on_import( ctx: Ctx<{ id: string }> ) {
		// the file and its text; filesOf refuses a file too big or not plain text
		const { file } = await ctx.filesOf( { file: { maxBytes: IMPORT_MAX_BYTES, types: ["text/plain"] } } );
		const text = await readFile( file.path, "utf-8" );

		// throws 400 when the text has too many characters (code points)
		const isTooLong = [...text].length > TEXT_MAX;
		if( isTooLong ) {
			throw new HttpError( 400, "text too long" );
		}

		// titled by the name of the file without ".txt", "import" when nothing is left
		const fileTitle = file.name.replace( /\.txt$/i, "" ).trim( ).slice( 0, TITLE_MAX );
		const title = fileTitle || "import";

		// stored, then its id
		const id = await this._addNote( ctx, title, text );
		ctx.status( 201 ).json( { id } );
	}

	/**
	 * Deletes the note, after a recent step-up.
	 */
	async on_delete( ctx: Ctx ) {
		// throws 404 for an unknown note
		const id = ctx.paramValue( "id", "uuid" );
		const isRemoved = await notesModel.remove( id );
		if( !isRemoved ) {
			throw new HttpError( 404, "unknown note" );
		}

		// the live channel tells every open page
		live.notify( { event: "deleted", id } );
		ctx.ok( );
	}

	/**
	 * The words of every note, counted by the "stats" worker.
	 */
	async on_stats( ctx: Ctx<Stats> ) {
		const texts = await notesModel.texts( );
		const stats = await this._stats( ).call( "count", { texts } ) as Stats;
		ctx.json( stats );
	}

	/**
	 * the worker reports the progress of the task: the answer gives its id at once
	 */
	async on_recount( ctx: Ctx<{ task: string }> ) {
		// throws 503 when the worker is not running
		const stats = this._stats( );

		// the task, created for the user, given to the worker
		const texts = await notesModel.texts( );
		const task = tasks.create( ctx.session.user );
		stats.post( "recount", { task, texts } );

		ctx.status( 202 ).json( { task } );
	}

	/**
	 * Stores the note and tells the live channel, returns its id.
	 */
	private async _addNote( ctx: Ctx<any>, title: string, text: string ): Promise<string> {
		const note = await notesModel.add( title, text, ctx.session.user.login );
		live.notify( { event: "created", id: note.id, title, author: note.author } );
		return note.id;
	}

	/**
	 * The worker that counts the words (started by the main); throws 503 when it is not
	 * running.
	 */
	private _stats( ): WorkerHandle {
		const stats = Workers.get( "stats" );
		if( !stats ) {
			throw new HttpError( 503 );
		}

		return stats;
	}
}

/**
 * The logged user.
 */
export class MeEP extends EndPoints {
	/**
	 * Declares the route: any logged user may see himself.
	 */
	constructor( ) {
		super( );
		this.get( "/", this.on_me, { need: null } );
	}

	/**
	 * The logged user.
	 */
	on_me( ctx: Ctx<Identity> ) {
		ctx.json( ctx.session.user );
	}
}
