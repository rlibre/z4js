// The live notifications: the page opens /api/live/notes (with a ticket, the group is
// guarded) and receives an event each time a note is created or deleted.

import { Channel } from "@r-libre/z4js";
import type { WSocket } from "@r-libre/z4js";

/**
 * The live endpoint: keeps the open sockets and sends them the note events.
 */
export class LiveChannel extends Channel {
	private readonly _sockets = new Set<WSocket>( );	// the open sockets

	/**
	 * Declares /notes. The events tell titles and authors of notes: readers only.
	 */
	constructor( ) {
		super( );

		this.route( "/notes", {
			onOpen: socket => {
				this._sockets.add( socket );
			},
			// the clients only listen: what they send is ignored
			onMessage: ( ) => { },
			onClose: socket => {
				this._sockets.delete( socket );
			},
		}, { need: "notes/read" } );
	}

	/**
	 * Sends the event to every open socket.
	 */
	notify( event: object ) {
		for( const socket of this._sockets ) {
			socket.send( event );
		}
	}
}

// the one live channel, mounted by the main, told by the end points
export const live = new LiveChannel( );
