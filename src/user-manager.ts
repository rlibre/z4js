/**
 *     _____ __
 *    |__   /  / _
 *      /  /  /_| |_
 *     /  /\____   _|
 *    /_____|   |_|
 *
 * @file user-manager.ts
 * @author Etienne Cochard
 *
 * @copyright (c) 2026 R-libre ingenierie
 *
 * Use of this source code is governed by an MIT-style license
 * that can be found in the LICENSE file or at https://opensource.org/licenses/MIT.
 **/

// UserManager: the users and the groups kept by z4js in a database, a UserStore.
// It stores and finds; Auth decides. Created by the application before database.open,
// like any model:
//
//   export const users = new UserManager( );             // tables z4_users, z4_groups
//   const groupId = await users.addGroup( "editors", ["notes/create", "notes/read"] );
//   await users.addUser( "alice", "secret password", [groupId] );
//
// Tables of z4js (the prefix is an option), with the types every database has: ids,
// logins and hashes in varchar, lists (groups of a user, rights of a group) in text
// holding JSON written and read here.
//
// Passwords are hashed by password.ts; an unknown login does the same work as a wrong
// password, and a weaker hash is stored again at the next login.
//
// An older database of z4js (tables users and groups without prefix) is copied into
// the new tables when they are created; the old tables are left untouched.

import { randomUUID } from "node:crypto";
import type { Database } from "./database";
import type { Db } from "./dialect";
import { Model } from "./model";
import { hashPassword, needsRehash, verifyPassword } from "./password";
import type { Group, Identity, UserStore } from "./stores";
import { isArray, isString } from "./tools";

const DEFAULT_PREFIX = "z4_";
const DEFAULT_PRIORITY = 10;

/**
 * Options of a UserManager.
 */
export interface UserManagerOptions {
	database?: Database;	// Database.main by default
	prefix?: string;		// of the tables, "z4_" by default
	priority?: number;		// of its migration, 10 by default
}

/**
 * The strings of a JSON list (text column, or a value already parsed by a driver), an
 * empty list for anything else.
 */
function stringList( value: unknown ): string[] {
	let list = value;

	// text: parsed, an invalid one gives an empty list
	if( isString( value ) ) {
		try {
			list = JSON.parse( value );
		}
		catch {
			return [];
		}
	}

	return isArray( list ) ? list.filter( isString ) : [];
}

/**
 * The users and the groups of the application, in two tables of a database: a
 * UserStore, with the methods to administer them.
 */
export class UserManager extends Model implements UserStore {
	private readonly _users: string;	// table of the users
	private readonly _groups: string;	// table of the groups

	/**
	 * Registers the model in its database, before its open.
	 */
	constructor( options: UserManagerOptions = {} ) {
		const prefix = options.prefix ?? DEFAULT_PREFIX;
		super( `${prefix}users`, { priority: options.priority ?? DEFAULT_PRIORITY, database: options.database } );

		this._users = `${prefix}users`;
		this._groups = `${prefix}groups`;
	}

	/**
	 * Creates the tables the first time, with the users and groups of an older database
	 * of z4js.
	 */
	override async onMigrate( db: Db, version: number ): Promise<number> {
		// returns when the tables exist
		if( await this.hasTable( db, this._users ) ) {
			return Math.max( version, 1 );
		}

		await db`create table ${db( this._groups )} ( id varchar( 36 ) primary key, name varchar( 100 ) not null unique, rights text not null )`;
		await db`create table ${db( this._users )} ( id varchar( 36 ) primary key, login varchar( 255 ) not null unique, group_ids text not null, password varchar( 255 ) )`;

		await this._copyOlder( db );
		return Math.max( version, 1 );
	}

	// ### UserStore ############################################################

	/**
	 * The identity of the user, null if unknown.
	 */
	async get( id: string ): Promise<Identity> {
		const [row] = await this.db`select id, login, group_ids from ${this.db( this._users )} where id = ${id}`;
		if( !row ) {
			return null;
		}

		return { id: String( row.id ), login: String( row.login ), groups: stringList( row.group_ids ) };
	}

	/**
	 * The id of the user if the password is right, null otherwise. An unknown login, or
	 * an account without local password, takes the same time. A weaker hash is stored
	 * again.
	 */
	async verifyPassword( login: string, password: string ): Promise<string> {
		// the hash of the login, null when unknown or without local password
		const [row] = isString( login ) ? await this.db`select id, password from ${this.db( this._users )} where login = ${login}` : [];
		const stored = isString( row?.password ) ? row.password : null;

		// returns null when refused (verifyPassword does the same work without a hash)
		const isValid = await verifyPassword( password, stored );
		if( !isValid ) {
			return null;
		}

		// a hash made with weaker settings: stored again
		const id = String( row.id );
		if( needsRehash( stored ) ) {
			await this.setPassword( id, password );
		}

		return id;
	}

	/**
	 * Every group with its rights.
	 */
	async groups( ): Promise<Group[]> {
		const rows = await this.db`select id, name, rights from ${this.db( this._groups )}`;
		return rows.map( r => ( { id: String( r.id ), name: String( r.name ), rights: stringList( r.rights ) } ) );
	}

	/**
	 * Gives the user these groups. Call auth.setGroups, which checks the actor first.
	 */
	async setGroups( userId: string, groupIds: string[] ): Promise<void> {
		await this.db`update ${this.db( this._users )} set group_ids = ${JSON.stringify( groupIds )} where id = ${userId}`;
	}

	// ### Administration #######################################################

	/**
	 * Adds a group, returns its id. Throws if the name is taken.
	 */
	async addGroup( name: string, rights: string[] ): Promise<string> {
		const id = randomUUID( );
		await this.db`insert into ${this.db( this._groups )} ( id, name, rights ) values ( ${id}, ${name}, ${JSON.stringify( rights )} )`;
		return id;
	}

	/**
	 * Adds a user, returns his id. password null: no local password (he cannot log in
	 * with one). Throws if the login is taken, or for an invalid password.
	 */
	async addUser( login: string, password: string, groupIds: string[] ): Promise<string> {
		const id = randomUUID( );
		const hash = password === null ? null : await hashPassword( password );
		await this.db`insert into ${this.db( this._users )} ( id, login, group_ids, password ) values ( ${id}, ${login}, ${JSON.stringify( groupIds )}, ${hash} )`;
		return id;
	}

	/**
	 * Sets the password of the user; null removes his local password. Throws for an
	 * invalid password. His sessions stay open: call auth.revokeUser to end them.
	 */
	async setPassword( id: string, password: string ): Promise<void> {
		const hash = password === null ? null : await hashPassword( password );
		await this.db`update ${this.db( this._users )} set password = ${hash} where id = ${id}`;
	}

	// ### Internals ############################################################

	/**
	 * Copies the groups and the users of an older database of z4js (tables groups and
	 * users without prefix), when there are some.
	 */
	private async _copyOlder( db: Db ): Promise<void> {
		// the groups: id, name, rights (a JSON list)
		const hasGroups = await this.hasTable( db, "groups" ) && await this.hasField( db, "groups", "rights" );
		if( hasGroups ) {
			for( const g of await db`select id, name, rights from groups` ) {
				const rights = JSON.stringify( stringList( g.rights ) );
				await db`insert into ${db( this._groups )} ( id, name, rights ) values ( ${String( g.id )}, ${String( g.name )}, ${rights} )`;
			}
		}

		// returns when there are no older users: login, grps (a JSON list), password
		const hasUsers = await this.hasTable( db, "users" ) && await this.hasField( db, "users", "grps" );
		if( !hasUsers ) {
			return;
		}

		// the password column came with a later version of z4js
		let rows: Record<string, any>[];
		if( await this.hasField( db, "users", "password" ) ) {
			rows = await db`select id, login, grps, password from users`;
		}
		else {
			rows = await db`select id, login, grps from users`;
		}

		for( const u of rows ) {
			const groupIds = JSON.stringify( stringList( u.grps ) );
			const password = isString( u.password ) ? u.password : null;
			await db`insert into ${db( this._users )} ( id, login, group_ids, password ) values ( ${String( u.id )}, ${String( u.login )}, ${groupIds}, ${password} )`;
		}
	}
}
