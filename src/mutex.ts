/**
 *     _____ __
 *    |__   /  / _
 *      /  /  /_| |_
 *     /  /\____   _|
 *    /_____|   |_|
 *
 * @file mutex.ts
 * @author Etienne Cochard
 *
 * @copyright (c) 2026 R-libre ingenierie
 *
 * Use of this source code is governed by an MIT-style license
 * that can be found in the LICENSE file or at https://opensource.org/licenses/MIT.
 **/

// Named mutexes shared by all the threads of the process (main thread and workers).
//
//   const stock = new Mutex( "stock" );
//   await stock.withLock( 5000, async ( ) => { ... } );     // LockError if not taken within 5 s
//   const r = await stock.tryLock( 100, ( ) => ... );       // null if held elsewhere
//
// The state lives in a SharedArrayBuffer made by the main thread and given to the
// workers in workerData (workers.ts). A slot holds 0 when free, otherwise the thread
// id of its holder + 1 (the main thread is 0): when a worker dies holding a mutex, the
// main thread releases it (releaseThread), otherwise it would stay locked forever.
//
// Limits: names are ASCII, NAME_LENGTH characters at most, and MAX_MUTEXES names in all
// over the life of the process, because a name is never freed. Names must therefore be
// fixed ("stock", "backup"...), never made per resource (an uuid per item would fill
// the table).
//
// Slot 0 locks the name table, slot 1 is the shutdown flag: once closed (shutdown),
// no mutex can be taken any more (LockError "shutdown").

import { isMainThread, threadId, workerData } from "node:worker_threads";

// names in all over the life of the process (a name is never freed)
const MAX_MUTEXES = 128;
// longest name, in characters (one byte each, ASCII)
const NAME_LENGTH = 64;
const NAME_RE = /^[\x20-\x7e]{1,64}$/;

// the slot that locks the name table, the shutdown flag, then one slot per name
const NAMES_SLOT = 0;
const SHUTDOWN_SLOT = 1;
const FIRST_SLOT = 2;

// longest wait between two checks of a slot (a missed notify costs that much at most)
const POLL_MS = 50;

/**
 * The shared state of the mutexes, made by the main thread and given to each worker.
 */
export interface MutexBuffers {
	state: SharedArrayBuffer;	// Int32 slots: name table lock, shutdown flag, then one per name
	names: SharedArrayBuffer;	// the names, NAME_LENGTH bytes each, 0 padded
}

/**
 * A mutex could not be taken: timeout, or shutdown in progress.
 */
export class LockError extends Error {
	/**
	 * reason: why the mutex was not taken.
	 */
	constructor( message: string, readonly reason: "timeout" | "shutdown" ) {
		super( message );
		this.name = "LockError";
	}
}

// value of a slot held by this thread
const ME = threadId + 1;

// one set of buffers per process: made by the main thread at the first use, received
// by the workers in workerData.mutexes
let shared: { buffers: MutexBuffers, state: Int32Array, names: Uint8Array } = null;

/**
 * The buffers, to give to a worker (workers.ts).
 */
export function mutexBuffers( ): MutexBuffers {
	return views( ).buffers;
}

/**
 * The shared buffers and their views, made or received at the first use. Throws in a
 * worker not started by Workers (no buffers in its workerData).
 */
function views( ) {
	// returns the views already made
	if( shared ) {
		return shared;
	}

	// the main thread makes the buffers, a worker receives them
	let buffers: MutexBuffers;
	if( isMainThread ) {
		const stateBuffer = new SharedArrayBuffer( 4 * ( FIRST_SLOT + MAX_MUTEXES ) );
		const namesBuffer = new SharedArrayBuffer( NAME_LENGTH * MAX_MUTEXES );
		buffers = { state: stateBuffer, names: namesBuffer };
	}
	else {
		buffers = workerData?.mutexes;
	}

	// throws for a worker not started by Workers
	if( !buffers ) {
		throw new Error( "mutex: no shared buffers (worker not started by Workers)" );
	}

	// the views, kept for the life of the thread
	const state = new Int32Array( buffers.state );
	const names = new Uint8Array( buffers.names );
	shared = { buffers, state, names };
	return shared;
}

// ### Slots ####################################################################

/**
 * Takes the slot if it is free, without waiting. True if taken.
 */
function tryTake( state: Int32Array, slot: number ): boolean {
	return Atomics.compareExchange( state, slot, 0, ME ) === 0;
}

/**
 * Frees the slot if holder holds it (this thread by default), and wakes its waiters.
 * False if holder did not hold it.
 */
function release( state: Int32Array, slot: number, holder = ME ): boolean {
	// returns false when the slot is not held by holder
	const wasHolder = Atomics.compareExchange( state, slot, holder, 0 ) === holder;
	if( !wasHolder ) {
		return false;
	}

	// the slot is free: wakes the waiting threads
	Atomics.notify( state, slot );
	return true;
}

/**
 * Takes the slot within timeoutMs, blocking the thread: only for the name table, held
 * a few microseconds. False on timeout.
 */
function takeSync( state: Int32Array, slot: number, timeoutMs: number ): boolean {
	const end = Date.now( ) + timeoutMs;

	while( !tryTake( state, slot ) ) {
		// returns false once the time is over
		const left = end - Date.now( );
		if( left <= 0 ) {
			return false;
		}

		// sleeps until the holder releases it (POLL_MS at most)
		const holder = Atomics.load( state, slot );
		if( holder ) {
			Atomics.wait( state, slot, holder, Math.min( POLL_MS, left ) );
		}
	}

	return true;
}

/**
 * Takes the slot within timeoutMs, without blocking the event loop. False on timeout.
 */
async function take( state: Int32Array, slot: number, timeoutMs: number ): Promise<boolean> {
	const end = Date.now( ) + timeoutMs;

	while( !tryTake( state, slot ) ) {
		// returns false once the time is over
		const left = end - Date.now( );
		if( left <= 0 ) {
			return false;
		}

		// waits until the holder releases it (POLL_MS at most)
		const holder = Atomics.load( state, slot );
		if( holder ) {
			const waiting = Atomics.waitAsync( state, slot, holder, Math.min( POLL_MS, left ) );
			if( waiting.async ) {
				await waiting.value;
			}
		}
	}

	return true;
}

/**
 * The slot of the name, registered at the first use. Throws if the name table cannot
 * be locked, or is full.
 */
function slotOf( name: string ): number {
	const { state, names } = views( );

	// throws if the name table stays locked for 1 s
	const isTableLocked = takeSync( state, NAMES_SLOT, 1000 );
	if( !isTableLocked ) {
		throw new Error( "mutex: cannot lock the name table" );
	}

	try {
		for( let i = 0; i < MAX_MUTEXES; i++ ) {
			const at = i * NAME_LENGTH;

			// a free entry: the name is new, written there
			const isFree = !names[at];
			if( isFree ) {
				for( let j = 0; j < name.length; j++ ) {
					names[at + j] = name.charCodeAt( j );
				}

				return FIRST_SLOT + i;
			}

			// the entry of the name: already registered
			const isThisName = nameAt( names, at ) === name;
			if( isThisName ) {
				return FIRST_SLOT + i;
			}
		}
	}
	finally {
		release( state, NAMES_SLOT );
	}

	// throws when every entry holds another name
	throw new Error( `mutex: more than ${MAX_MUTEXES} names` );
}

/**
 * The name written at offset at of the name table.
 */
function nameAt( names: Uint8Array, at: number ): string {
	// the name ends at the first 0, or after NAME_LENGTH bytes
	let end = at;
	while( end < at + NAME_LENGTH && names[end] ) {
		end++;
	}

	return String.fromCharCode( ...names.subarray( at, end ) );
}

// ### Mutex ####################################################################

/**
 * A named lock shared by every thread of the process: one holder at a time.
 */
export class Mutex {
	private readonly _slot: number;	// its slot in the shared state

	/**
	 * The mutex of this name, registered at its first use in the process. Throws for a
	 * name not ASCII or too long, or when the name table is full.
	 */
	constructor( readonly name: string ) {
		// throws for a name not ASCII or too long
		const isValidName = NAME_RE.test( name );
		if( !isValidName ) {
			throw new Error( `mutex: name must be ASCII, ${NAME_LENGTH} characters at most` );
		}

		// throws when the name table is full
		this._slot = slotOf( name );
	}

	/**
	 * Runs fn holding the mutex. Throws a LockError if not taken within timeoutMs, or
	 * after shutdown.
	 */
	async withLock<T>( timeoutMs: number, fn: ( ) => T ): Promise<Awaited<T>> {
		// throws a LockError on timeout (or shutdown, from _lock)
		const isTaken = await this._lock( timeoutMs );
		if( !isTaken ) {
			throw new LockError( `mutex "${this.name}": lock timeout`, "timeout" );
		}

		return this._run( fn );
	}

	/**
	 * Runs fn holding the mutex, null if held elsewhere for timeoutMs (a task already
	 * running, for a cron). The result of fn is returned: it tells "done" from "busy".
	 * Throws a LockError after shutdown.
	 */
	async tryLock<T>( timeoutMs: number, fn: ( ) => T ): Promise<Awaited<T>> {
		// returns null when held elsewhere (throws a LockError at shutdown, from _lock)
		const isTaken = await this._lock( timeoutMs );
		if( !isTaken ) {
			return null;
		}

		return this._run( fn );
	}

	/**
	 * Takes the mutex within timeoutMs. False on timeout; throws a LockError after
	 * shutdown, even when the shutdown started while waiting.
	 */
	private async _lock( timeoutMs: number ): Promise<boolean> {
		// throws a LockError when the shutdown started
		const { state } = views( );
		checkOpen( state );

		// waits for the slot
		const taken = await take( state, this._slot, timeoutMs );

		// shutdown started while waiting: released at once, throws a LockError
		const closedWhileWaiting = taken && Atomics.load( state, SHUTDOWN_SLOT ) !== 0;
		if( closedWhileWaiting ) {
			release( state, this._slot );
			checkOpen( state );
		}

		return taken;
	}

	/**
	 * Runs fn, then releases the mutex, even when fn throws.
	 */
	private async _run<T>( fn: ( ) => T ): Promise<Awaited<T>> {
		try {
			return await fn( );
		}
		finally {
			release( views( ).state, this._slot );
		}
	}
}

/**
 * Throws a LockError once the shutdown started (closeMutexes).
 */
function checkOpen( state: Int32Array ) {
	const isShutdown = Atomics.load( state, SHUTDOWN_SLOT ) !== 0;
	if( isShutdown ) {
		throw new LockError( "mutex: shutdown in progress", "shutdown" );
	}
}

// ### Main thread ###############################################################

/**
 * Releases the mutexes held by a dead thread, returns their names (to log).
 */
export function releaseThread( deadThreadId: number ): string[] {
	const { state, names } = views( );
	const released: string[] = [];

	// each slot the dead thread holds is freed
	for( let i = 0; i < MAX_MUTEXES; i++ ) {
		const wasHeld = release( state, FIRST_SLOT + i, deadThreadId + 1 );
		if( wasHeld ) {
			released.push( nameAt( names, i * NAME_LENGTH ) );
		}
	}

	return released;
}

/**
 * No new mutex can be taken any more, then waits until the held ones are released.
 * Returns the names still held after timeoutMs (to log).
 */
export async function closeMutexes( timeoutMs: number ): Promise<string[]> {
	// no mutex can be taken from now on
	const { state, names } = views( );
	Atomics.store( state, SHUTDOWN_SLOT, 1 );

	// the names of the mutexes held at this moment
	const held = ( ) => {
		const list: string[] = [];
		for( let i = 0; i < MAX_MUTEXES; i++ ) {
			const isHeld = Atomics.load( state, FIRST_SLOT + i ) !== 0;
			if( isHeld ) {
				list.push( nameAt( names, i * NAME_LENGTH ) );
			}
		}

		return list;
	};

	// waits until they are all released, or the time is over
	const end = Date.now( ) + timeoutMs;

	while( held( ).length && Date.now( ) < end ) {
		await new Promise( resolve => setTimeout( resolve, 20 ) );
	}

	return held( );
}
