// Entry file of the workers (dist/workers.js): every worker class is registered here.

import { Mutex, Worker, runWorker } from "@r-libre/z4js";

/**
 * Counts the words of the notes. The mutex shows a lock shared by every thread,
 * "recount" a long task whose progress the client follows.
 */
class Stats extends Worker {
	private readonly _mutex = new Mutex( "stats" );	// shared by every thread

	/**
	 * "count" answers the count at once, "recount" counts as a task. Throws on any other
	 * message.
	 */
	async onMessage( type: string, data: { texts: string[], task?: string } ) {
		switch( type ) {
			case "count": {
				// under the lock (1 s at most), counted in one go
				return this._mutex.withLock( 1000, ( ) => {
					const words = countWords( data.texts );
					this.log.info( "stats.counted", { notes: data.texts.length, words } );
					return { notes: data.texts.length, words, by: this.id };
				} );
			}
			case "recount": {
				return this._recount( data.texts, data.task );
			}
			default: {
				throw new Error( `stats: unknown message "${type}"` );
			}
		}
	}

	/**
	 * One note at a time, slowed down on purpose so that the progress can be seen.
	 */
	private async _recount( texts: string[], task: string ) {
		const progress = this.progress( task );
		let words = 0;

		for( let i = 0; i < texts.length; i++ ) {
			// the task fails when the server stops meanwhile
			const isRunning = await this.wait( 400 );
			if( !isRunning ) {
				return progress.fail( "arrêt du serveur" );
			}

			// one more note counted, reported with the percentage done
			const counted = i + 1;
			words += countWords( [texts[i]] );
			const percent = Math.round( counted * 100 / texts.length );
			progress.step( `note ${counted} / ${texts.length} : ${words} mots`, percent );
		}

		progress.done( `${texts.length} notes, ${words} mots` );
	}
}

/**
 * The count of words of the texts: runs of non-blank characters.
 */
function countWords( texts: string[] ): number {
	return texts.reduce( ( n, text ) => n + ( text.match( /\S+/g )?.length ?? 0 ), 0 );
}

// the classes of the workers, then the worker of this thread runs
Worker.register( "stats", Stats );
runWorker( );
