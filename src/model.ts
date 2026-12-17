/**
 *     _____ __
 *    |__   /  / _
 *      /  /  /_| |_
 *     /  /\____   _|
 *    /_____|   |_|
 *
 * @file model.ts
 * @author Etienne Cochard
 *
 * @copyright (c) 2026 R-libre ingenierie
 *
 * Use of this source code is governed by an MIT-style license
 * that can be found in the LICENSE file or at https://opensource.org/licenses/MIT.
 **/

// Base class of all models: a model owns one table (or a few) of its database and
// knows how to create it, migrate it and validate it (Database.open does it).
//
// A model is also the only way to its data: the queries of the application are
// methods of its models, on this.db, never written anywhere else. Anyone who needs
// the data imports the model:
//
//   export const notesModel = new NotesModel( );          // exported by its module
//   const note = await notesModel.get( id );              // anywhere else
//
// A model belongs to Database.main, unless it names another database:
//
//   super( "notes", { priority: 40 } );
//   super( "customers", { database: legacy } );
//
// this.db is the transaction in progress of its database (database.transaction,
// migration), else the connection given to its database.open. The SQL written by the
// models is theirs; the tools (hasTable...) use the dialect of the database.

import { Database } from "./database";
import type { Db, Dialect } from "./dialect";

const DEFAULT_PRIORITY = 100;

/**
 * Options of a model.
 */
export interface ModelOptions {
	// lower migrates first (a table referenced by another must migrate before it);
	// equal priorities keep their order of creation. 100 by default
	priority?: number;
	// the database of the model, Database.main by default
	database?: Database;
}

/**
 * Base class of the models: a model owns one table (or a few) of its database,
 * migrates it at startup, validates it, and holds the queries on its data.
 * D: what this.db is typed as (SqliteDb...).
 */
export class Model<D extends Db = Db> {
	readonly modelName: string;		// unique in its database (messages, z4_versions): not necessarily a table name
	readonly priority: number;		// see ModelOptions
	readonly database: Database;	// the database of its data

	/**
	 * Registers the model in its database, before its open: models are created and
	 * exported at import time, like the end points. Throws if its name is taken in its
	 * database, if its database is already opened, or for a model that defines
	 * onMigrate in a read-only database.
	 */
	constructor( modelName: string, options: ModelOptions = {} ) {
		this.modelName = modelName;
		this.priority = options.priority ?? DEFAULT_PRIORITY;
		this.database = options.database ?? Database.main;

		// the methods of the subclass are already on the prototype chain: a model that
		// keeps the onMigrate of this class has nothing to migrate. throws if refused by
		// its database
		const hasMigration = this.onMigrate !== Model.prototype.onMigrate;
		this.database.register( this, hasMigration );
	}

	/**
	 * For the queries of the model: the transaction in progress of its database, else
	 * its connection. Throws before database.open (a programming error), or in a
	 * transaction already over.
	 */
	protected get db( ): D {
		return this.database.currentDb( this.modelName ) as unknown as D;
	}

	/**
	 * The dialect of its database, known once database.open (or check) was called;
	 * throws before.
	 */
	protected get dialect( ): Dialect {
		return this.database.dialect;
	}

	// ### To override ##########################################################

	/**
	 * Creates or migrates the table(s). Receives the connection of the migration
	 * transaction and the stored version (0 the first time), returns the new version.
	 */
	async onMigrate( _db: Db, version: number ): Promise<number> {
		return version;
	}

	/**
	 * Called at startup to validate the database: throws to make the startup fail.
	 */
	async onValidate( _db: Db ): Promise<void> {
	}

	// ### Tools ################################################################
	// they all take the connection to use: inside onMigrate it is the one of the
	// migration transaction, so they see what the previous models just created

	/**
	 * True if the table "[schema.]name" (or a view of that name) exists.
	 */
	protected async hasTable( db: Db, table: string ): Promise<boolean> {
		const { schema, name } = this._locate( table );
		return this.dialect.tableExists( db, schema, name );
	}

	/**
	 * True if the table has this column.
	 */
	protected async hasField( db: Db, table: string, field: string ): Promise<boolean> {
		const { schema, name } = this._locate( table );
		return this.dialect.fieldExists( db, schema, name, field );
	}

	/**
	 * The type of the column as the database names it, null if there is no such column.
	 */
	protected async fieldType( db: Db, table: string, field: string ): Promise<string> {
		const { schema, name } = this._locate( table );
		return this.dialect.fieldType( db, schema, name, field );
	}

	/**
	 * True if the table has this index.
	 */
	protected async hasIndex( db: Db, table: string, index: string ): Promise<boolean> {
		const { schema, name } = this._locate( table );
		return this.dialect.indexExists( db, schema, name, index );
	}

	/**
	 * The schema and the name of "[schema.]table". Without prefix, the default schema
	 * of the dialect: where an unqualified "create table" puts it.
	 */
	private _locate( table: string ): { schema: string, name: string } {
		// returns the default schema when the name has no prefix
		const dot = table.indexOf( "." );
		if( dot === -1 ) {
			return { schema: this.dialect.defaultSchema, name: table };
		}

		return { schema: table.slice( 0, dot ), name: table.slice( dot + 1 ) };
	}
}
