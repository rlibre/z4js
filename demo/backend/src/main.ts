// Entry point of the demo: configuration, database, sessions, routes, workers, server.

import { join } from "node:path";
import { Auth, Config, ConfigError, Database, Logger, RouteGroup, SecurityLog, SessionManager, Workers, serve } from "@r-libre/z4js";
import database from "@r-libre/z4js/sqlite";
import { startBackups } from "./backup";
import { DemoConfig } from "./config";
import { live } from "./live";
import { users } from "./models";
import { MeEP, NotesEP } from "./notes";
import { tasks } from "./tasks";

// the configuration: every problem of the file at once, then the process ends
let config: DemoConfig;
try {
	config = Config.load( DemoConfig );
}
catch( e ) {
	console.error( e instanceof ConfigError ? e.message : e );
	process.exit( 1 );
}

// the logs of the process
const logger = Logger.create( config.log );
SecurityLog.create( { file: config.securityLog.file } );

// exclusive in production: one instance only (z4js keeps state in memory). not in
// debug, so that the database can be opened in an SQL editor meanwhile
const sql = database( join( config.data, "demo.db" ), { exclusive: !config.debug } );

// the users (UserManager, a model of models.ts) and the sessions (table z4_sessions),
// both in the database: the session store is created before the migration
const sessions = new SessionManager( );
const auth = new Auth( { config, users, sessions } );

// every table created or migrated in one transaction, the demo accounts with them
// (models registered at the import of models.ts), then validated. throws if another
// instance holds the database, or if a migration or a validation fails
await Database.main.open( sql );

// the workers: the entry file is dist/workers.js, next to this one
const workers = new Workers( { config, tasks } );
// found again by the end points (Workers.get)
await workers.start( "stats" );

const stopBackups = startBackups( config );

// the routes: every route of /api needs a session; /auth is open (login, refresh,
// logout, stepup)
const api = RouteGroup.guarded( "/api", auth )
	.add( "/notes", new NotesEP( ) )
	.add( "/me", new MeEP( ) )
	.add( "/live", live )
	.add( "/tasks", tasks );

const open = RouteGroup.unprotected( "/auth" )
	.add( "/", auth.endPoints );

// the server, until SIGTERM or SIGINT; then the backups, the workers, the database and
// the logs stop
await serve( {
	config,
	groups: [api, open],
	statics: [{ path: "/", folder: config.www }],
	onStop: async ( ) => {
		stopBackups( );
		await workers.stop( );
		await sql.end( );
		logger.close( );
	},
} );
