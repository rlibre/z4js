// The models of the demo: the users and groups (UserManager of z4js), the notes table
// and its queries, the demo accounts created on the first start, the backup. Nobody
// else touches these data: the main and the end points import the models.

import { randomUUID } from "node:crypto";
import { rmSync } from "node:fs";
import { Model, UserManager } from "@r-libre/z4js";
import type { Db } from "@r-libre/z4js";
import type { SqliteDb } from "@r-libre/z4js/sqlite";

// the users and groups of the demo, tables z4_users and z4_groups (priority 10)
export const users = new UserManager( );

/**
 * A note in the list.
 */
export interface NoteHead {
	id: string;		// UUID
	title: string;	// as typed
	author: string;	// login of its author
	created: Date;	// creation time
}

/**
 * A whole note.
 */
export interface Note extends NoteHead {
	text: string;	// its content
}

/**
 * The notes table and its queries.
 */
export class NotesModel extends Model<SqliteDb> {
	/**
	 * After users (priority 20): a note has an author.
	 */
	constructor( ) {
		super( "notes", { priority: 40 } );
	}

	/**
	 * Creates the table on the first start.
	 */
	override async onMigrate( db: Db, version: number ): Promise<number> {
		if( !await this.hasTable( db, "notes" ) ) {
			await db`create table notes ( id text primary key, title text not null, text text not null, author text not null, created datetime not null )`;
		}

		return Math.max( version, 1 );
	}

	/**
	 * Every note, the newest first, without its text.
	 */
	async list( ): Promise<NoteHead[]> {
		return await this.db`select id, title, author, created from notes order by created desc` as NoteHead[];
	}

	/**
	 * The note, null if unknown.
	 */
	async get( id: string ): Promise<Note> {
		const [note] = await this.db`select * from notes where id = ${id}` as Note[];
		return note ?? null;
	}

	/**
	 * Adds a note, returns it.
	 */
	async add( title: string, text: string, author: string ): Promise<Note> {
		const note: Note = { id: randomUUID( ), title, text, author, created: new Date( ) };
		await this.db`insert into notes ${this.db( note )}`;
		return note;
	}

	/**
	 * Removes the note: false if unknown.
	 */
	async remove( id: string ): Promise<boolean> {
		const { count } = await this.db`delete from notes where id = ${id}`;
		return count > 0;
	}

	/**
	 * The texts of every note, for the word count.
	 */
	async texts( ): Promise<string[]> {
		const rows = await this.db`select text from notes`;
		return rows.map( r => r.text as string );
	}
}

// registered at import, like every model of the application
export const notesModel = new NotesModel( );

/**
 * Two groups and two accounts, only when there is no group yet: a migration, so they
 * are created in the same transaction as the tables, through the UserManager.
 */
class DemoAccountsModel extends Model {
	/**
	 * After the users and groups (10).
	 */
	constructor( ) {
		super( "demo-accounts", { priority: 50 } );
	}

	/**
	 * Writes the accounts on the first start.
	 */
	override async onMigrate( _db: Db, version: number ): Promise<number> {
		// returns at once when there are groups already
		const groups = await users.groups( );
		if( groups.length > 0 ) {
			return Math.max( version, 1 );
		}

		// each account with its own group
		const accounts = [
			{ name: "admin", rights: ["*"], password: "admin-demo" },
			{ name: "reader", rights: ["notes/read"], password: "reader-demo" },
		];

		for( const a of accounts ) {
			const groupId = await users.addGroup( a.name, a.rights );
			await users.addUser( a.name, a.password, [groupId] );
		}

		return Math.max( version, 1 );
	}
}

export const demoAccountsModel = new DemoAccountsModel( );

/**
 * The copy of the whole database: no table of its own, nothing to migrate.
 */
class BackupModel extends Model {
	/**
	 * Default priority: nothing to migrate.
	 */
	constructor( ) {
		super( "backup" );
	}

	/**
	 * Copies the database into the file, replaced.
	 */
	async copyTo( file: string ): Promise<void> {
		// vacuum into refuses an existing file
		rmSync( file, { force: true } );
		await this.db`vacuum into ${file}`;
	}
}

export const backupModel = new BackupModel( );
