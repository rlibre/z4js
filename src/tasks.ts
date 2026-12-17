/**
 *     _____ __
 *    |__   /  / _
 *      /  /  /_| |_
 *     /  /\____   _|
 *    /_____|   |_|
 *
 * @file tasks.ts
 * @author Etienne Cochard
 *
 * @copyright (c) 2026 R-libre ingenierie
 *
 * Use of this source code is governed by an MIT-style license
 * that can be found in the LICENSE file or at https://opensource.org/licenses/MIT.
 **/

// Progress of long tasks run by the workers, sent to the clients through a WebSocket.
//
// The main thread creates the task: the handler gets its id at once and answers with
// it, so the client can match the messages it receives. The worker reports on it:
//
//   handler   const task = tasks.create( ctx.session.user );        // or { broadcast: true }
//             importer.post( "run", { task, file } );              // the object of the worker (workers.start)
//             ctx.status( 202 ).json( { task } );
//
//   worker    const progress = this.progress( data.task );          // "start"
//             progress.step( "line 300 / 1200", 25 );               // text, optional percent
//             progress.done( );                                     // or progress.fail( "..." )
//
//   main      api.add( "/tasks", tasks );     // a Channel: ticket, then the socket
//
// Messages received by the client: { task, phase: "start" | "step" | "end", text?,
// percent?, ok? }. The text is plain text, never HTML.
//
// Refused by default:
// - the messages of a task go to the sockets of the user who created it only, unless
//   the task is created with broadcast (then every connected user of the group)
// - a worker reports only on a task created by the main thread. The one exception is a
//   broadcast task (a scheduled job: nobody asked for it): the worker creates it
// - a socket without user (unprotected group) is closed: tasks need a session
//
// A client that connects while a task runs receives its current state (start, then
// the last step). A task ends when its worker says so, or when the worker dies (fail).

import { randomUUID } from "node:crypto";
import { HttpError } from "./http-error";
import { isNumber, isString, isUUID } from "./tools";
import { Channel } from "./ws";
import type { WSocket } from "./ws";

// tasks running at the same time: above, create( ) answers 503
const MAX_TASKS = 1000;

// longest text of a step, in characters (anything longer is cut)
export const MAX_TASK_TEXT = 256;

export type TaskPhase = "start" | "step" | "end";

/**
 * What a worker sends to the main thread about a task (workers.ts).
 */
export interface TaskReport {
	id: string;				// the task (a UUID)
	phase: TaskPhase;		// start, step or end
	text?: string;			// plain text shown by the client
	percent?: number;		// 0 to 100, absent if unknown
	ok?: boolean;			// end: succeeded
	broadcast?: boolean;	// a task created by the worker itself: always broadcast
}

/**
 * What a client receives.
 */
export interface TaskMessage {
	task: string;			// the task (a UUID)
	phase: TaskPhase;		// start, step or end
	text?: string;			// plain text, never HTML
	percent?: number;		// 0 to 100, absent if unknown
	ok?: boolean;			// end: succeeded
}

/**
 * Options of tasks.create.
 */
export interface TaskOptions {
	broadcast?: boolean;	// sent to every connected user, not only to the one who created the task
}

/**
 * A running task, as the main thread follows it.
 */
interface Task {
	id: string;				// a UUID, the key of the task
	user: string;			// null: broadcast only
	broadcast: boolean;		// followed by every connected user
	worker: string;			// id of the worker that started it ("name@class#instance"), null before
	text: string;			// text of the last step, "" if none
	percent: number;		// percent of the last step, null if unknown
}

/**
 * The running tasks and the sockets that follow them (see the header).
 */
export class Tasks extends Channel {
	private readonly _tasks = new Map<string, Task>( );	// the running tasks, by id
	private readonly _sockets = new Set<WSocket>( );	// the open sockets, all of them with a user

	/**
	 * The channel of the tasks, to mount in a guarded group.
	 */
	constructor( ) {
		super( );

		// the clients only listen; any logged user follows the tasks he may see (his own,
		// the broadcast ones)
		this.route( "/", {
			onOpen: socket => {
				this._open( socket );
			},
			onMessage: ( ) => { },
			onClose: socket => {
				this._sockets.delete( socket );
			},
		}, { need: null } );
	}

	/**
	 * A new task for the user (the one of the request), or for everybody with broadcast.
	 * Returns its id, to give to the worker and to the client. Throws without user nor
	 * broadcast, and a 503 HttpError above MAX_TASKS running tasks.
	 */
	create( user: string | { id: string }, options: TaskOptions = {} ): string {
		// throws for a task nobody would follow
		const owner = isString( user ) ? user : user?.id;
		const isBroadcast = !!options.broadcast;
		const hasFollower = !!owner || isBroadcast;
		if( !hasFollower ) {
			throw new Error( "tasks: a task needs a user, or broadcast" );
		}

		// throws a 503 HttpError when too many tasks run
		return this._add( owner ?? null, isBroadcast ).id;
	}

	/**
	 * A report of a worker. Returns why it was refused, null if accepted (workers.ts logs
	 * it). Throws a 503 HttpError for a new broadcast task above MAX_TASKS.
	 */
	report( r: TaskReport, worker: string ): string {
		let task = this._tasks.get( r.id );

		// a broadcast task created by the worker itself, at its start (throws above MAX_TASKS)
		const isWorkerBroadcast = !task && r.phase === "start" && r.broadcast && isUUID( r.id );
		if( isWorkerBroadcast ) {
			task = this._add( null, true, r.id );
		}

		// returns a refusal for a task unknown, or started by another worker
		if( !task ) {
			return "unknown task";
		}

		const isOtherWorker = !!task.worker && task.worker !== worker;
		if( isOtherWorker ) {
			return "task of another worker";
		}

		task.worker = worker;

		// the text of a step or of the end, plain text cut to MAX_TASK_TEXT
		const text = isString( r.text ) ? r.text.slice( 0, MAX_TASK_TEXT ) : "";

		// sent to the sockets that follow the task; returns a refusal for an unknown phase
		switch( r.phase ) {
			case "start": {
				this._send( task, { task: task.id, phase: "start" } );
				break;
			}
			case "step": {
				task.text = text;
				task.percent = isNumber( r.percent ) ? Math.min( 100, Math.max( 0, r.percent ) ) : null;
				this._send( task, this._stepOf( task ) );
				break;
			}
			case "end": {
				this._end( task, r.ok === true, text );
				break;
			}
			default: {
				return "unknown phase";
			}
		}

		return null;
	}

	/**
	 * The worker died: its running tasks fail.
	 */
	workerEnded( worker: string ) {
		// a copy: _end removes the task from the map
		for( const task of [...this._tasks.values( )] ) {
			if( task.worker === worker ) {
				this._end( task, false, "worker ended" );
			}
		}
	}

	/**
	 * Registers a new task (a new UUID unless id is given). Throws a 503 HttpError above
	 * MAX_TASKS running tasks.
	 */
	private _add( user: string, broadcast: boolean, id: string = randomUUID( ) ): Task {
		// throws a 503 HttpError when too many tasks run
		if( this._tasks.size >= MAX_TASKS ) {
			throw new HttpError( 503 );
		}

		// the task, without worker until its start
		const task: Task = { id, user, broadcast, worker: null, text: "", percent: null };
		this._tasks.set( id, task );
		return task;
	}

	/**
	 * Forgets the task and sends its end ("" for no text).
	 */
	private _end( task: Task, ok: boolean, text: string ) {
		this._tasks.delete( task.id );
		this._send( task, { task: task.id, phase: "end", ok, ...( text ? { text } : {} ) } );
	}

	/**
	 * The step message of the task, from its last step (no percent if unknown).
	 */
	private _stepOf( task: Task ): TaskMessage {
		return {
			task: task.id,
			phase: "step",
			text: task.text,
			...( task.percent === null ? {} : { percent: task.percent } ),
		};
	}

	/**
	 * A socket that opens catches up with the running tasks it may see. A socket without
	 * user is closed.
	 */
	private _open( socket: WSocket ) {
		// returns after closing a socket without user (unprotected group)
		if( !socket.user ) {
			socket.close( 1008, "tasks need a session" );
			return;
		}

		this._sockets.add( socket );

		// each started task it may see: its start, then its last step if any
		for( const task of this._tasks.values( ) ) {
			const isVisible = !!task.worker && this._mayFollow( socket, task );
			if( isVisible ) {
				socket.send( { task: task.id, phase: "start" } satisfies TaskMessage );

				const hasStep = !!task.text || task.percent !== null;
				if( hasStep ) {
					socket.send( this._stepOf( task ) );
				}
			}
		}
	}

	/**
	 * Sends the message to every socket that follows the task.
	 */
	private _send( task: Task, message: TaskMessage ) {
		for( const socket of this._sockets ) {
			if( this._mayFollow( socket, task ) ) {
				socket.send( message );
			}
		}
	}

	/**
	 * True if the socket may follow the task: a broadcast task, or one of its user.
	 */
	private _mayFollow( socket: WSocket, task: Task ): boolean {
		return task.broadcast || String( socket.user?.id ) === task.user;
	}
}
