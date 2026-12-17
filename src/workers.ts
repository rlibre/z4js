/**
 *     _____ __
 *    |__   /  / _
 *      /  /  /_| |_
 *     /  /\____   _|
 *    /_____|   |_|
 *
 * @file workers.ts
 * @author Etienne Cochard
 *
 * @copyright (c) 2026 R-libre ingenierie
 *
 * Use of this source code is governed by an MIT-style license
 * that can be found in the LICENSE file or at https://opensource.org/licenses/MIT.
 **/

// Background workers (worker_threads).
//
// Every worker class lives in one entry file of the application, built as workers.js
// next to the main script. It registers the classes by name and calls runWorker:
//
//   class Mailer extends Worker {
//       async onMessage( type: string, data: any ) { ... }      // its result answers a call
//   }
//   class Poller extends Worker {                              // runs until its stop
//       async onRun( ) {
//           while( await this.wait( 3_600_000 ) ) { ... }      // false as soon as the worker stops
//       }
//   }
//   class Indexer extends Worker {                             // no onMessage: reads its messages itself
//       async onRun( ) {
//           let msg: WorkerMessage;
//           while( !this.signal.aborted ) {
//               if( msg = this.peekMessage( ) ) { ... }        // never waits. msg.reply( value ) answers a call
//               else if( this.files.length ) { ... }           // a piece of work
//               else { await this.waitMessage( ); }            // nothing to do: until a message or the stop
//           }
//       }
//   }
//   Worker.register( "mailer", Mailer );                       // a class, under a name
//   Worker.register( "render", Render );
//   Worker.register( "autom", Autom );
//   runWorker( );
//
// The main thread starts workers of these classes. Each one is an object it talks to:
//
//   const workers = new Workers( { config } );
//   const mailer = await workers.start( "mailer" );                                  // mailer@mailer
//   const render = await workers.start( "render", { instances: 4 } );                // render@render#0 .. #3
//   const press = await workers.start( "autom", { name: "press", data: { ip } } );   // press@autom
//   const oven = await workers.start( "autom", { name: "oven", data: { ip } } );     // same class, its own thread
//
//   mailer.post( "send", { to } );                             // one instance, in turn
//   render.broadcast( "clear-cache" );                         // every instance
//   const pdf = await render.call( "pdf", { id } );
//   press.on( "alarm", ( data, from ) => ... );                // posted by the worker
//   Workers.get( "autom", "oven" ).post( "write", { ... } );   // found again by class and name, anywhere
//   workers.list( );
//   await workers.stop( );
//
// A worker is a class and a name ("name@class"); without a name, it is named like its
// class. Its instances are interchangeable: post and call take one in turn, and none can
// be addressed. What must be addressed gets a name of its own (one worker per automaton).
//
// Lifecycle of a worker: onStart, then the messages (one at a time, in order) and
// onRun beside them. The stop fires this.signal at once (a wait in progress returns
// false), waits for the end of onRun, then runs onStop. An error that ends onRun stops
// the worker: like a crash, it is logged and not restarted.
//
// A worker without onMessage reads its messages in onRun, when it chooses to: peekMessage
// (at once, null if there is none), waitMessage (until one is there), getMessage (the
// next one, waited for, null at the stop). peekMessage reads the port itself, so a loop
// that never awaits still receives its messages, and its stop. The messages not read yet
// wait in a queue of MAX_INBOX: above, a call is rejected and a post is logged and lost.
//
// A worker receives the loaded configuration (frozen again on its side) and the
// shared mutexes (mutex.ts). Its log lines go to the main thread, which writes them:
// two threads writing the same file could mix their lines. A crashed worker is not
// restarted: it is logged, removed from the list, its pending calls fail and the
// mutexes it held are released.
//
// Debugging: each thread is named by the id of its worker ("press@autom",
// "render@render#2"), the name the debugger shows.
// VS Code attaches by itself to the workers of the process it debugs (breakpoints in
// the workers need the source maps of workers.js). In debug mode (config.mode), a
// worker stopped on a breakpoint must not be taken for a dead one: the calls have no
// timeout, and the stop waits for the workers instead of terminating them.

import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { dirname, join } from "node:path";
import { Worker as NodeWorker, isMainThread, parentPort, receiveMessageOnPort, workerData } from "node:worker_threads";
import type { Config } from "./config";
import { LOG_LEVELS } from "./logger";
import { Logger } from "./logger";
import type { LogLevel } from "./logger";
import { closeMutexes, mutexBuffers, releaseThread } from "./mutex";
import type { MutexBuffers } from "./mutex";
import type { TaskReport, Tasks } from "./tasks";
import { deepFreeze, isString, isUIntNumber } from "./tools";

// default timeout of a call, ms
const DEFAULT_CALL_MS = 30_000;

// messages not read yet by a worker without onMessage: above, refused
const MAX_INBOX = 100;

// fired when the worker stops. one per thread, and a thread runs one worker only: the
// module is loaded again by each thread, so this is the state of the worker of the thread
const stopper = isMainThread ? null : new AbortController( );

// the messages of the worker of the thread, when it reads them itself. set by runWorker,
// null for a worker that has an onMessage
let inbox: Inbox = null;

// the tasks opened by the onMessage or onRun in progress (see tracked)
const scope = isMainThread ? null : new AsyncLocalStorage<Set<Progress>>( );

// messages from the main thread to a worker
type ToWorker =
	| { k: "post", type: string, data: unknown }
	| { k: "call", id: number, type: string, data: unknown }
	| { k: "stop" };

// the messages a worker without onMessage reads itself
type Incoming = Exclude<ToWorker, { k: "stop" }>;

// messages from a worker to the main thread
type ToMain =
	| { k: "ready" }
	| { k: "post", type: string, data: unknown }
	| { k: "reply", id: number, ok: boolean, value?: unknown, error?: string }
	| { k: "log", level: LogLevel, event: string, data?: Record<string, unknown> }
	| { k: "task", report: TaskReport }
	| { k: "stopped" };

/**
 * What the main thread gives to a worker thread (its workerData).
 */
interface StartData {
	class: string;				// the name its class is registered under
	name: string;				// its own name
	instance: number;			// its number among the instances
	id: string;					// "name@class", or "name@class#instance"
	data: unknown;				// options.data of workers.start
	config: unknown;			// the loaded configuration, frozen again in the worker
	mutexes: MutexBuffers;		// the shared state of the mutexes (mutex.ts)
}

// ### Worker side ##############################################################

// the log of a worker: same methods as Logger, lines written by the main thread
export type WorkerLog = Pick<Logger, LogLevel>;

/**
 * A post or a call from the main thread, read by peekMessage or getMessage.
 */
export interface WorkerMessage {
	type: string;		// the type given to post or call
	data: unknown;		// the data given to post or call

	/**
	 * Answers a call, nothing for a post. To do before the next message is read: a call
	 * left without answer is rejected then.
	 */
	reply( value?: unknown ): void;
}

/**
 * Base class of the workers: the code that runs in a thread of its own, receives
 * messages from the main thread and answers or posts back.
 */
export abstract class Worker {
	// the classes of the entry file, by name. a static registry, because the classes
	// register themselves when the file is loaded, before runWorker picks one
	private static readonly _registry = new Map<string, new ( ) => Worker>( );

	readonly class: string;		// the name its class is registered under
	readonly name: string;		// its own name, given by workers.start (default: the name of its class)
	readonly instance: number;	// its number among the instances (0 without instances)
	readonly id: string;		// "name@class", or "name@class#instance" for a worker started with instances
	readonly data: unknown;		// what workers.start gave it (options.data): its own copy
	readonly config: Config;	// the loaded configuration, frozen
	readonly log: WorkerLog;	// its log, written by the main thread

	/**
	 * Made by runWorker, from the workerData of the thread.
	 */
	constructor( ) {
		// what the main thread gave
		const start = workerData as StartData;
		this.class = start.class;
		this.name = start.name;
		this.instance = start.instance;
		this.id = start.id;
		this.data = start.data;
		this.config = start.config as Config;

		// each log level sends its lines to the main thread
		const log = {} as WorkerLog;
		for( const level of LOG_LEVELS ) {
			log[level] = ( event, data ) => {
				send( { k: "log", level, event, data } );
			};
		}

		this.log = log;
	}

	/**
	 * Registers a class of the entry file, under the name workers.start asks for. Throws
	 * for a name already registered.
	 */
	static register( name: string, cls: new ( ) => Worker ) {
		// throws for a name already registered
		if( Worker._registry.has( name ) ) {
			throw new Error( `worker class "${name}" is already registered` );
		}

		Worker._registry.set( name, cls );
	}

	/**
	 * The class registered under the name, null if none.
	 */
	static find( name: string ) {
		return Worker._registry.get( name ) ?? null;
	}

	/**
	 * A message posted to the main thread (the on of its WorkerHandle).
	 */
	post( type: string, data?: unknown ) {
		send( { k: "post", type, data } );
	}

	/**
	 * The progress of a task created by the main thread (tasks.create, its id comes with
	 * the message), or of a new broadcast task created here ({ broadcast: true }: a
	 * scheduled job nobody asked for). Sends "start" at once.
	 */
	progress( task: string | { broadcast: true } ): Progress {
		// a task created by the main thread
		if( isString( task ) ) {
			return new Progress( task, false );
		}

		// a broadcast task created here
		return new Progress( randomUUID( ), true );
	}

	/**
	 * Called once, before any message.
	 */
	onStart( ): unknown {
		return undefined;
	}

	/**
	 * The work of a worker that runs until its stop (scheduled tasks, polling...).
	 * Started after onStart, beside the messages: workers.start does not wait for it.
	 */
	onRun( ): unknown {
		return undefined;
	}

	/**
	 * A post or a call from the main thread. For a call, the result is the answer.
	 * A worker without onMessage reads its messages itself, in onRun (peekMessage...).
	 */
	onMessage?( type: string, data: unknown ): unknown;

	/**
	 * Called at the stop, after the end of onRun, before the thread ends.
	 */
	onStop( ): unknown {
		return undefined;
	}

	/**
	 * Fired as soon as the stop is asked: to abort a fetch, a timer of
	 * node:timers/promises...
	 */
	get signal( ): AbortSignal {
		return stopper.signal;
	}

	/**
	 * True after ms, false at once when the worker stops (or is stopping).
	 */
	wait( ms: number ): Promise<boolean> {
		// false at once when already stopping
		const signal = stopper.signal;
		if( signal.aborted ) {
			return Promise.resolve( false );
		}

		// true at the end of the timer, false at the stop: the first one wins
		return new Promise( resolve => {
			const stop = ( ) => {
				clearTimeout( timer );
				resolve( false );
			};

			const timer = setTimeout( ( ) => {
				signal.removeEventListener( "abort", stop );
				resolve( true );
			}, ms );

			signal.addEventListener( "abort", stop, { once: true } );
		} );
	}

	/**
	 * The next message, null if there is none: never waits, for a loop that has work to
	 * do. It sees the stop too (this.signal), that a loop without await would never see.
	 * Throws in a worker that has an onMessage.
	 */
	peekMessage( ): WorkerMessage {
		return reader( ).peek( );
	}

	/**
	 * Resolves when a message is there (it is not read) or when the worker stops.
	 * Throws in a worker that has an onMessage.
	 */
	waitMessage( ): Promise<void> {
		return reader( ).wait( );
	}

	/**
	 * The next message, waited for. null: the worker stops. Throws in a worker that has
	 * an onMessage.
	 */
	async getMessage( ): Promise<WorkerMessage> {
		const box = reader( );

		for( ;; ) {
			// returns the next message, or null once stopping
			const message = box.peek( );
			const isOver = !!message || stopper.signal.aborted;
			if( isOver ) {
				return message;
			}

			// nothing yet: until a message or the stop
			await box.wait( );
		}
	}
}

/**
 * Sends a message to the main thread.
 */
function send( message: ToMain ) {
	parentPort.postMessage( message );
}

/**
 * The inbox of the worker. Throws for a worker that has an onMessage (no inbox).
 */
function reader( ): Inbox {
	if( !inbox ) {
		throw new Error( "peekMessage, waitMessage and getMessage are for a worker without onMessage" );
	}

	return inbox;
}

/**
 * The messages of a worker that reads them itself (peekMessage, waitMessage, getMessage)
 * instead of receiving them in onMessage: they wait here, MAX_INBOX at most.
 */
class Inbox {
	private readonly _queue: Incoming[] = [];				// the messages not read yet, oldest first
	private readonly _waiters: ( ( ) => void )[] = [];		// the waits in progress (wait), resolved by _wake
	private _owed = 0;										// the call read by the worker and not answered yet, 0 if none

	/**
	 * accept: what runWorker does with a message of the port.
	 */
	constructor( private readonly _accept: ( message: ToWorker ) => void ) {
		// the stop ends the waits in progress
		stopper.signal.addEventListener( "abort", ( ) => {
			this._wake( );
		} );
	}

	/**
	 * Queues a message of the main thread. Above MAX_INBOX, a call is rejected ("worker
	 * busy") and a post is logged and lost.
	 */
	add( message: Incoming ) {
		const hasRoom = this._queue.length < MAX_INBOX;
		if( hasRoom ) {
			this._queue.push( message );
			this._wake( );
		}
		else if( message.k === "call" ) {
			send( { k: "reply", id: message.id, ok: false, error: "worker busy" } );
		}
		else {
			send( { k: "log", level: "warn", event: "worker.message.dropped", data: { type: message.type } } );
		}
	}

	/**
	 * The next message, null if there is none or when stopping. Never waits.
	 */
	peek( ): WorkerMessage {
		// the call read before and left without answer is rejected
		this.settle( );

		// read from the port itself: a loop that never awaits would receive nothing, not even its stop
		let next: { message: ToWorker };
		while( next = receiveMessageOnPort( parentPort ) ) {
			this._accept( next.message );
		}

		// returns null when stopping, or when nothing waits
		if( stopper.signal.aborted ) {
			return null;
		}

		const message = this._queue.shift( );
		if( !message ) {
			return null;
		}

		// a call is owed an answer until the next message is read
		const call = message.k === "call" ? message.id : 0;
		this._owed = call;

		// reply answers the call once, if it is still owed
		return {
			type: message.type,
			data: message.data,
			reply: value => {
				const isOwed = call !== 0 && this._owed === call;
				if( isOwed ) {
					this._owed = 0;
					send( { k: "reply", id: call, ok: true, value } );
				}
			},
		};
	}

	/**
	 * Resolves when a message is there (it is not read) or when the worker stops.
	 */
	wait( ): Promise<void> {
		// at once when a message waits, or when stopping
		const isReady = this._queue.length > 0 || stopper.signal.aborted;
		if( isReady ) {
			return Promise.resolve( );
		}

		// otherwise at the next message, or the stop (_wake)
		return new Promise( resolve => {
			this._waiters.push( resolve );
		} );
	}

	/**
	 * Rejects the call read and left without answer: it must not wait for its timeout.
	 */
	settle( ) {
		if( this._owed ) {
			send( { k: "reply", id: this._owed, ok: false, error: "no answer" } );
			this._owed = 0;
		}
	}

	/**
	 * Resolves every wait in progress.
	 */
	private _wake( ) {
		const waiting = this._waiters.splice( 0 );
		for( const resolve of waiting ) {
			resolve( );
		}
	}
}

/**
 * The progress of one task, seen from the worker (see tasks.ts): "start" at its
 * creation, then the steps, then done or fail. Nothing is sent once it ended.
 */
export class Progress {
	private _ended = false;					// done or fail was called: nothing more is sent
	private readonly _owner: Set<Progress>;	// the open tasks of the onMessage or onRun that made it, null outside

	/**
	 * Made by worker.progress( ): sends "start".
	 */
	constructor( readonly id: string, broadcast: boolean ) {
		// one of the open tasks of the onMessage or onRun in progress (closed at its end)
		this._owner = scope.getStore( ) ?? null;
		this._owner?.add( this );

		// "start", with broadcast for a task created by the worker
		send( { k: "task", report: { id, phase: "start", ...( broadcast ? { broadcast } : {} ) } } );
	}

	/**
	 * True once done or fail was called.
	 */
	get isEnded( ): boolean {
		return this._ended;
	}

	/**
	 * A step: text shown by the client (plain text), percent from 0 to 100, absent if
	 * unknown. Nothing once ended.
	 */
	step( text: string, percent?: number ) {
		if( !this._ended ) {
			send( { k: "task", report: { id: this.id, phase: "step", text, percent } } );
		}
	}

	/**
	 * Ends the task with success.
	 */
	done( text?: string ) {
		this._end( true, text );
	}

	/**
	 * Ends the task with a failure.
	 */
	fail( text: string ) {
		this._end( false, text );
	}

	/**
	 * Sends the end, once.
	 */
	private _end( ok: boolean, text: string ) {
		// returns when already ended
		if( this._ended ) {
			return;
		}

		// no longer open, then "end"
		this._ended = true;
		this._owner?.delete( this );
		send( { k: "task", report: { id: this.id, phase: "end", ok, text } } );
	}
}

/**
 * Runs onMessage or onRun, then ends the tasks it left open: done if it succeeded, fail
 * if it threw (and throws again). A forgotten done must not leave a progress bar
 * running forever.
 */
async function tracked( fn: ( ) => unknown ): Promise<unknown> {
	const open = new Set<Progress>( );

	try {
		// the tasks made by fn are added to open (Progress constructor)
		const result = await scope.run( open, fn );

		// fn succeeded: its open tasks are done (a copy: done removes them from the set)
		for( const progress of [...open] ) {
			progress.done( );
		}

		return result;
	}
	catch( e ) {
		// fn threw: its open tasks fail, then throws again
		for( const progress of [...open] ) {
			progress.fail( "failed" );
		}

		throw e;
	}
}

/**
 * To call at the end of the entry file: instantiates the worker named in workerData.
 * Throws in the main thread, or for a class not registered.
 */
export async function runWorker( ): Promise<void> {
	// throws outside a worker thread
	if( isMainThread ) {
		throw new Error( "runWorker: to be called in the workers entry file only" );
	}

	// throws for a class not registered in the entry file
	const start = workerData as StartData;
	const cls = Worker.find( start.class );
	if( !cls ) {
		throw new Error( `worker class "${start.class}" is not registered in the workers entry file` );
	}

	// the configuration frozen again, then the worker
	deepFreeze( start.config );
	const worker = new cls( );

	// one message at a time, in order (like the WebSocket messages)
	let chain = Promise.resolve( );
	let run = Promise.resolve( );

	// a message of the port: queued in the inbox, or handled in turn
	const accept = ( message: ToWorker ) => {
		// the stop is signaled at once, not after the messages in the queue
		if( message.k === "stop" ) {
			stopper.abort( );
		}
		else if( inbox ) {
			inbox.add( message );
			return;
		}

		chain = chain.then( ( ) => handle( worker, message, ( ) => run ) );
	};

	// no onMessage: the worker reads its messages itself
	if( !worker.onMessage ) {
		inbox = new Inbox( accept );
	}

	parentPort.on( "message", accept );

	// onStart, then the main thread knows it is ready
	await worker.onStart( );
	send( { k: "ready" } );

	// stopped during onStart: onStop may already have run
	if( !stopper.signal.aborted ) {
		run = runLoop( worker );
	}
}

/**
 * Runs onRun to its end. An error that ends it stops the worker, like a crash (the
 * process exits with 1), unless it is already stopping.
 */
async function runLoop( worker: Worker ): Promise<void> {
	try {
		await tracked( ( ) => worker.onRun( ) );
	}
	catch( e ) {
		// logged; returns when the worker is stopping anyway
		worker.log.error( "worker.run.failed", { error: e } );
		if( stopper.signal.aborted ) {
			return;
		}

		// a loop that died must be seen: the worker ends, like after a crash
		stopper.abort( );
		try {
			await worker.onStop( );
		}
		finally {
			process.exit( 1 );
		}
	}
	finally {
		// a call read in onRun and left without answer is rejected
		inbox?.settle( );
	}
}

/**
 * Handles one message of the main thread. run: the onRun in progress, waited for by
 * the stop.
 */
async function handle( worker: Worker, message: ToWorker, run: ( ) => Promise<void> ) {
	switch( message.k ) {
		// a post: an error is logged
		case "post": {
			try {
				await tracked( ( ) => worker.onMessage( message.type, message.data ) );
			}
			catch( e ) {
				worker.log.error( "worker.message.failed", { type: message.type, error: e } );
			}
			break;
		}

		// a call: the result or the error is the answer
		case "call": {
			try {
				const value = await tracked( ( ) => worker.onMessage( message.type, message.data ) );
				send( { k: "reply", id: message.id, ok: true, value } );
			}
			catch( e ) {
				const error = e instanceof Error ? e.message : String( e );
				send( { k: "reply", id: message.id, ok: false, error } );
			}
			break;
		}

		// the stop: the end of onRun, then onStop, then the thread ends in any case
		case "stop": {
			try {
				await run( );
				await worker.onStop( );
			}
			finally {
				send( { k: "stopped" } );
				parentPort.close( );
			}
			break;
		}
	}
}

// ### Main side ################################################################

// a class or a worker name: no "@" nor "#", so that an id reads one way only
const NAME_RE = /^[^@#\s]+$/;

/**
 * "name@class": a started worker, in the logs and in the debugger. Its instances add
 * "#n" when it was started with instances (see StartOptions).
 */
function workerId( cls: string, name: string ): string {
	return `${name}@${cls}`;
}

/**
 * Options of new Workers.
 */
export interface WorkersOptions {
	config: Config;		// the loaded configuration
	file?: string;		// the entry file of the workers, default: workers.js next to the main script
	tasks?: Tasks;		// receives the progress of the tasks reported by the workers (tasks.ts)
}

/**
 * Options of workers.start.
 */
export interface StartOptions {
	// the name of the worker, default: the name of its class. two workers of the same
	// class need a name each
	name?: string;
	// that many interchangeable instances, served in turn. as soon as it is given (even
	// 1), each instance has its number in its id: "name@class#0"
	instances?: number;
	// given to the worker (this.data), like the arguments of a constructor. copied to
	// its thread: plain data, no function, no open connection
	data?: unknown;
}

/**
 * One thread of a started worker, as workers.list returns it.
 */
export interface WorkerInfo {
	id: string;										// "name@class", or "name@class#instance" for a worker started with instances
	class: string;									// the name its class is registered under
	name: string;									// its own name
	instance: number;								// its number among the instances
	threadId: number;								// the id of its thread
	started: Date;									// when it was started
	state: "starting" | "running" | "stopping";		// running once its onStart ended
}

// a handler of the messages a worker posts
type PostHandler = ( data: unknown, from: WorkerInfo ) => unknown;

/**
 * One thread of a started worker, seen from the main thread.
 */
interface Running {
	info: WorkerInfo;		// what workers.list returns
	thread: NodeWorker;		// the Node thread
	group: Group;			// the worker it belongs to
	// the calls waiting for their answer, by id. timer null: no timeout (debug)
	calls: Map<number, { resolve: ( v: unknown ) => void, reject: ( e: Error ) => void, timer: NodeJS.Timeout }>;
}

/**
 * One started worker: its threads and its handlers, shared by Workers (which starts
 * and ends the threads) and by its WorkerHandle (which talks to them).
 */
interface Group {
	handle: WorkerHandle;					// the object the application talks to
	threads: Running[];						// its running threads, one per instance
	handlers: Map<string, PostHandler>;		// by message type
}

/**
 * A started worker, seen from the main thread: the object the application talks to.
 * Made by workers.start, found again by Workers.get.
 */
export class WorkerHandle {
	readonly id: string;		// "name@class"
	readonly class: string;		// the name its class is registered under
	readonly name: string;		// its own name
	private _turn = 0;			// the instance whose turn is next
	private _nextCall = 1;		// id of the next call

	/**
	 * Made by workers.start( ). threads and handlers are shared with its Group. debug:
	 * the calls have no timeout.
	 */
	constructor(
		cls: string,
		name: string,
		private readonly _threads: Running[],
		private readonly _handlers: Map<string, PostHandler>,
		private readonly _debug: boolean,
	) {
		this.id = workerId( cls, name );
		this.class = cls;
		this.name = name;
	}

	/**
	 * Posts to one instance, in turn. Throws if the worker is not running.
	 */
	post( type: string, data?: unknown ) {
		this._pick( ).thread.postMessage( { k: "post", type, data } satisfies ToWorker );
	}

	/**
	 * Posts to every instance. Throws if the worker is not running.
	 */
	broadcast( type: string, data?: unknown ) {
		for( const running of this._running( ) ) {
			running.thread.postMessage( { k: "post", type, data } satisfies ToWorker );
		}
	}

	/**
	 * Calls one instance, in turn: the result of its onMessage, or its reply. Rejects on
	 * error, timeout or crash. Throws if the worker is not running.
	 */
	call<T = unknown>( type: string, data?: unknown, timeoutMs = DEFAULT_CALL_MS ): Promise<T> {
		// throws if the worker is not running
		const running = this._pick( );
		const id = this._nextCall++;

		return new Promise<T>( ( resolve, reject ) => {
			// rejects after timeoutMs, except in debug: the worker may be stopped on a breakpoint
			let timer: NodeJS.Timeout = null;
			if( !this._debug ) {
				timer = setTimeout( ( ) => {
					running.calls.delete( id );
					reject( new Error( `worker "${this.id}": call "${type}" timeout` ) );
				}, timeoutMs );
			}

			// waits for the reply (_receive) or the end of the thread
			running.calls.set( id, { resolve: resolve as ( v: unknown ) => void, reject, timer } );
			running.thread.postMessage( { k: "call", id, type, data } satisfies ToWorker );
		} );
	}

	/**
	 * Handles the messages of this type posted by the worker (one handler per type).
	 */
	on( type: string, handler: PostHandler ) {
		this._handlers.set( type, handler );
	}

	/**
	 * Its running threads. Throws if there is none.
	 */
	private _running( ): Running[] {
		if( !this._threads.length ) {
			throw new Error( `worker "${this.id}" is not running` );
		}

		return this._threads;
	}

	/**
	 * The next thread, in turn among the instances. Throws if there is none.
	 */
	private _pick( ): Running {
		const list = this._running( );
		this._turn %= list.length;
		return list[this._turn++];
	}
}

// the Workers of the process, for Workers.get. a global on purpose: the workers are
// threads of the process, unique by nature (like the names of the mutexes), and a
// handler finds the one it calls without having it passed down from the main
let current: Workers = null;

/**
 * The workers seen from the main thread: starts them, finds them again, lists and
 * stops them. One per process.
 */
export class Workers {
	private readonly _groups = new Map<string, Group>( );	// the started workers, by worker id
	private readonly _file: string;							// the entry file of the workers

	/**
	 * Throws if a Workers already exists in the process.
	 */
	constructor( private readonly _options: WorkersOptions ) {
		// throws for a second Workers
		if( current ) {
			throw new Error( "Workers: one per process, already created" );
		}

		// the entry file, next to the main script by default
		this._file = _options.file ?? join( dirname( process.argv[1] ), "workers.js" );
		current = this;
	}

	/**
	 * The started worker of this class and name (without name: the one named like its
	 * class). null if it is not started, or ended.
	 */
	static get( cls: string, name = cls ): WorkerHandle {
		return current?._groups.get( workerId( cls, name ) )?.handle ?? null;
	}

	/**
	 * Starts a worker of this registered class and resolves once it ran its onStart (each
	 * of its instances). The result is the object to talk to it. Throws for an invalid
	 * class, name or instances, a worker already started, or a thread that failed.
	 */
	async start( cls: string, options: StartOptions = {} ): Promise<WorkerHandle> {
		// throws for an invalid class or name
		const name = options.name ?? cls;
		const isValidId = NAME_RE.test( cls ) && NAME_RE.test( name );
		if( !isValidId ) {
			throw new Error( `worker: invalid class or name ("${cls}", "${name}")` );
		}

		// throws for a worker already started
		const id = workerId( cls, name );
		if( this._groups.has( id ) ) {
			throw new Error( `worker "${id}" is already started` );
		}

		// instances given: a group, each instance has its number. throws for an invalid count
		const numbered = options.instances !== undefined;
		const count = numbered ? options.instances : 1;
		const isValidCount = isUIntNumber( count ) && count >= 1;
		if( !isValidCount ) {
			throw new Error( `worker "${id}": instances must be an integer of 1 or more` );
		}

		// the worker is registered under its id, its threads still to come
		const threads: Running[] = [];
		const handlers = new Map<string, PostHandler>( );
		const handle = new WorkerHandle( cls, name, threads, handlers, this._options.config.debug );
		const group: Group = { handle, threads, handlers };
		this._groups.set( id, group );

		// its threads, each one until its onStart ended; throws if one fails
		try {
			const spawning = Array.from( { length: count }, ( _, i ) => this._spawn( group, i, numbered, options.data ) );
			await Promise.all( spawning );
		}
		catch( e ) {
			// no thread at all (data that cannot be copied...): the name is free again
			this._forget( group );
			throw e;
		}

		return handle;
	}

	/**
	 * Every thread of every worker (copies).
	 */
	list( ): WorkerInfo[] {
		return this._all( ).map( running => ( { ...running.info } ) );
	}

	/**
	 * No new mutex, the held ones are released, then each worker runs its onStop.
	 * A worker still there after timeoutMs (config.server.shutdownMs) is terminated.
	 */
	async stop( timeoutMs = this._options.config.server.shutdownMs ): Promise<void> {
		const logger = Logger.app;

		// no new mutex, and waits for the held ones (logged if some stay held)
		const held = await closeMutexes( timeoutMs );
		if( held.length ) {
			logger.warn( "worker.mutex.held", { mutexes: held } );
		}

		// each thread is asked to stop, and waited for until its exit
		const stopping = this._all( ).map( running => new Promise<void>( resolve => {
			running.info.state = "stopping";

			// terminated after timeoutMs, except in debug: a worker stopped on a breakpoint is waited for
			let timer: NodeJS.Timeout = null;
			if( !this._options.config.debug ) {
				timer = setTimeout( ( ) => {
					logger.warn( "worker.stop.timeout", { worker: running.info.id } );
					void running.thread.terminate( );
				}, timeoutMs );
			}

			running.thread.once( "exit", ( ) => {
				clearTimeout( timer );
				resolve( );
			} );

			running.thread.postMessage( { k: "stop" } satisfies ToWorker );
		} ) );

		await Promise.all( stopping );
	}

	/**
	 * Starts one thread of the worker. Resolves once its onStart ended, rejects if it
	 * crashes or exits before.
	 */
	private _spawn( group: Group, instance: number, numbered: boolean, data: unknown ): Promise<void> {
		const { config } = this._options;
		const logger = Logger.app;
		const { handle } = group;

		// what the thread receives
		const id = numbered ? `${handle.id}#${instance}` : handle.id;
		const start: StartData = {
			class: handle.class,
			name: handle.name,
			instance,
			id,
			data,
			config,
			mutexes: mutexBuffers( ),
		};

		// the thread, named for the debugger and for worker_threads.threadName
		const thread = new NodeWorker( this._file, { workerData: start, name: id } );

		// added to the threads of its worker
		const running: Running = {
			info: {
				id,
				class: handle.class,
				name: handle.name,
				instance,
				threadId: thread.threadId,
				started: new Date( ),
				state: "starting",
			},
			thread,
			group,
			calls: new Map( ),
		};

		group.threads.push( running );

		return new Promise<void>( ( resolve, reject ) => {
			// its messages; "ready" resolves
			thread.on( "message", ( message: ToMain ) => {
				this._receive( running, message, resolve );
			} );

			// a crash is logged; rejects while starting
			thread.on( "error", e => {
				logger.error( "worker.crashed", { worker: id, error: e } );
				if( running.info.state === "starting" ) {
					reject( e );
				}
			} );

			// its end, expected or not
			thread.on( "exit", code => {
				// removed from its worker, its pending calls fail
				this._remove( running );

				for( const call of running.calls.values( ) ) {
					clearTimeout( call.timer );
					call.reject( new Error( `worker "${id}" ended` ) );
				}

				// its running tasks fail
				this._options.tasks?.workerEnded( id );

				// the mutexes it held are released (logged)
				const released = releaseThread( running.info.threadId );
				if( released.length ) {
					logger.warn( "worker.mutex.released", { worker: id, mutexes: released } );
				}

				// an end not asked for is logged, and rejects while starting
				if( running.info.state !== "stopping" ) {
					logger.error( "worker.exited", { worker: id, code } );
					reject( new Error( `worker "${id}" exited (${code})` ) );
				}
			} );
		} );
	}

	/**
	 * A message of a thread. ready: resolves its start.
	 */
	private _receive( running: Running, message: ToMain, ready: ( ) => void ) {
		const logger = Logger.app;
		const worker = running.info.id;

		switch( message.k ) {
			// its onStart ended
			case "ready": {
				running.info.state = "running";
				ready( );
				break;
			}

			// a post: given to the handler of its type (its error logged), logged if none
			case "post": {
				const handler = running.group.handlers.get( message.type );
				if( handler ) {
					const handled = Promise.resolve( ).then( ( ) => handler( message.data, { ...running.info } ) );
					void handled.catch( e => {
						logger.error( "worker.handler.failed", { worker, type: message.type, error: e } );
					} );
				}
				else {
					logger.warn( "worker.post.unhandled", { worker, type: message.type } );
				}
				break;
			}

			// the answer of a call still waiting (ignored after its timeout)
			case "reply": {
				const call = running.calls.get( message.id );
				if( call ) {
					running.calls.delete( message.id );
					clearTimeout( call.timer );
					if( message.ok ) {
						call.resolve( message.value );
					}
					else {
						call.reject( new Error( message.error ) );
					}
				}
				break;
			}

			// a log line, written with the id of the worker
			case "log": {
				// the level comes from the worker: checked against the list, as the event name is by the logger
				const isValidLine = ( LOG_LEVELS as readonly string[] ).includes( message.level ) && isString( message.event );
				if( isValidLine ) {
					logger[message.level]( message.event, { ...message.data, worker } );
				}
				break;
			}

			// a progress report, for the Tasks
			case "task": {
				this._task( running, message.report );
				break;
			}

			// the thread ends: its exit does the rest
			case "stopped": {
				break;
			}
		}
	}

	/**
	 * A progress report: passed to the Tasks, logged if refused (no Tasks, not theirs,
	 * too many tasks).
	 */
	private _task( running: Running, report: TaskReport ) {
		const { tasks } = this._options;
		const logger = Logger.app;

		// the reason of a refusal, null if accepted
		let refused = "no Tasks given to Workers";

		try {
			if( tasks ) {
				refused = tasks.report( report, running.info.id );
			}
		}
		catch {
			refused = "too many tasks";
		}

		if( refused ) {
			logger.warn( "worker.task.refused", { worker: running.info.id, reason: refused } );
		}
	}

	/**
	 * Every thread of every worker.
	 */
	private _all( ): Running[] {
		return [...this._groups.values( )].flatMap( group => group.threads );
	}

	/**
	 * Removes an ended thread from its worker, and forgets the worker without threads.
	 */
	private _remove( running: Running ) {
		const { threads } = running.group;
		const at = threads.indexOf( running );
		if( at >= 0 ) {
			threads.splice( at, 1 );
		}

		this._forget( running.group );
	}

	/**
	 * A worker without thread left is not started any more: Workers.get returns null,
	 * and its class and name may be started again.
	 */
	private _forget( group: Group ) {
		const { id } = group.handle;
		const isGone = !group.threads.length && this._groups.get( id ) === group;
		if( isGone ) {
			this._groups.delete( id );
		}
	}
}
