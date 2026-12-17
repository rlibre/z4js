// Access to the z4js backend: the session tokens (memory only, a reload
// logs out), a refresh on 401, the password asked again when a route needs a step-up,
// the live events and the progress of the tasks, fired as global messages
// ("note.created", "note.deleted", "task.start", "task.step", "task.end"): the views
// do not know they come through a WebSocket.

import { Application, InputBox } from "x4js";

// the backend, set at build time (x4.config.json "define"): the page may come from the
// dev server of x4js (another port), the backend then allows its origin (server.cors)
declare const API_URL: string;

/**
 * A note in the list.
 */
export interface Note {
	id: string;			// UUID
	title: string;		// as typed
	author: string;		// login of its author
	created: string;	// creation time, as JSON gives it
}

/**
 * A message of /api/live/notes: a note was created or deleted.
 */
export interface LiveEvent {
	event: "created" | "deleted";	// what happened to the note
	id: string;						// the note
	title?: string;					// created only
	author?: string;				// created only
}

/**
 * A message of /api/tasks: the progress of a task of a worker.
 */
export interface TaskEvent {
	task: string;						// id of the task
	phase: "start" | "step" | "end";	// where the task is
	text?: string;						// what the worker tells
	percent?: number;					// how much is done, 0 to 100
	ok?: boolean;						// at the end: whether it succeeded
}

// an error answer: the HTTP status and the short message of the backend
type ServerError = Error & { status: number };

/**
 * The tokens of the session.
 */
interface Tokens {
	access: string;		// sent with every call
	refresh: string;	// gives new tokens when the access one expired
}

/**
 * The calls to the backend, with the tokens of the session (see the header).
 */
class Server {
	private _tokens: Tokens = null;	// null when logged out

	/**
	 * Opens a session; throws when the backend refuses it.
	 */
	async login( login: string, password: string ) {
		this._tokens = await this._send<Tokens>( "POST", "/auth/login", { login, password } );
	}

	/**
	 * Ends the session; a failure of the backend is ignored, the tokens are forgotten
	 * anyway.
	 */
	async logout( ) {
		if( this._tokens ) {
			await this._send( "POST", "/auth/logout", { refresh: this._tokens.refresh } ).catch( ( ): void => { } );
			this._tokens = null;
		}
	}

	/**
	 * A call to the API: refresh on 401, step-up on 403 "step-up required", then once again.
	 * A FormData body is sent as multipart (files), anything else as JSON.
	 */
	async call<T = any>( method: string, path: string, body?: object | FormData ): Promise<T> {
		try {
			return await this._send<T>( method, path, body );
		}
		catch( e ) {
			const { status, message } = e as ServerError;

			// a 401: new tokens, if the refresh token still works
			let again = false;
			const isUnauthorized = status === 401;
			if( isUnauthorized ) {
				again = await this._refresh( );
			}

			// otherwise a step-up required: the password asked again
			const needsStepUp = !again && message === "step-up required";
			if( needsStepUp ) {
				again = await this._stepUp( );
			}

			// throws the error when neither helped, otherwise the call once again
			if( !again ) {
				throw e;
			}

			return this._send<T>( method, path, body );
		}
	}

	/**
	 * Opens the live events of the notes and the progress of the tasks.
	 */
	async openSockets( ) {
		await this._openSocket<LiveEvent>( "/api/live/notes", e => `note.${e.event}` );
		await this._openSocket<TaskEvent>( "/api/tasks", e => `task.${e.phase}` );
	}

	/**
	 * A one-time ticket (POST on the endpoint path), then the socket within 1 s. Each
	 * message is fired as a global message, named by nameOf.
	 */
	private async _openSocket<E>( path: string, nameOf: ( event: E ) => string ) {
		// the ticket
		const { ticket } = await this.call<{ ticket: string }>( "POST", path );

		// the socket, on the same path
		const wsBase = API_URL.replace( /^http/, "ws" );
		const ws = new WebSocket( `${wsBase}${path}?ticket=${encodeURIComponent( ticket )}` );

		// each message, a global message
		ws.onmessage = e => {
			const event: E = JSON.parse( e.data );
			Application.fireGlobal( nameOf( event ), event );
		};
	}

	/**
	 * One call, with the access token; returns the JSON answer. Throws a ServerError when
	 * the status is not 2xx.
	 */
	private async _send<T>( method: string, path: string, body?: object | FormData ): Promise<T> {
		// multipart: the browser writes the content type, with its boundary
		const isMultipart = body instanceof FormData;
		const headers: Record<string, string> = isMultipart ? {} : { "content-type": "application/json" };
		if( this._tokens ) {
			headers.authorization = "Bearer " + this._tokens.access;
		}

		// the body as it is for multipart, as JSON otherwise, none without a body
		let payload: BodyInit = undefined;
		if( isMultipart ) {
			payload = body;
		}
		else if( body ) {
			payload = JSON.stringify( body );
		}

		// the answer and its JSON; a body that is not JSON gives no message
		const res = await fetch( API_URL + path, { method, headers, body: payload } );
		const json = await res.json( ).catch( ( ): any => null );

		// throws on an error status: z4js answers { error: "short message" }, never more
		if( !res.ok ) {
			const message = json?.error ?? res.statusText;
			const error: ServerError = Object.assign( new Error( message ), { status: res.status } );
			throw error;
		}

		return json;
	}

	/**
	 * New tokens from the refresh token. Returns false when there is no session or the
	 * backend refuses it (the session is then over).
	 */
	private async _refresh( ): Promise<boolean> {
		// returns false when logged out
		if( !this._tokens ) {
			return false;
		}

		// returns false when refused, and forgets the tokens
		try {
			this._tokens = await this._send<Tokens>( "POST", "/auth/refresh", { refresh: this._tokens.refresh } );
			return true;
		}
		catch {
			this._tokens = null;
			return false;
		}
	}

	/**
	 * Asks the password again and elevates the session. Returns false when the user
	 * cancels; throws when the backend refuses the password.
	 */
	private async _stepUp( ): Promise<boolean> {
		// returns false when no password is given
		const password = await InputBox.showAsync( "Cette action demande de confirmer votre mot de passe", "", "Confirmation", { password: true } );
		if( !password ) {
			return false;
		}

		await this._send( "POST", "/auth/stepup", { password } );
		return true;
	}
}

// the one access to the backend
export const server = new Server( );
