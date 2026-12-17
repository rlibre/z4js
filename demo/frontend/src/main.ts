// The demo frontend: a login dialog, then the notes (list, add, delete, word count
// done by a worker of the backend), refreshed live when a note changes. The recount is
// a task of the worker: its progress is shown as it comes.

import { Application, Button, Dialog, FileDialog, Flex, Form, HBox, Label, MessageBox, Notification, ProgressionBox, TextArea, TextEdit, VBox, asap } from "x4js";
import type { ComponentEvents, ComponentProps, CoreEvent, EventCallback } from "x4js";
import { server } from "./server";
import type { Note, TaskEvent } from "./server";

import "./main.scss";

/**
 * Shows the message of an error in a box.
 */
function showError( e: unknown ) {
	MessageBox.show( e instanceof Error ? e.message : String( e ) );
}

// ### Notes ####################################################################

/**
 * The events of the notes view.
 */
interface NotesViewEvents extends ComponentEvents {
	logout: CoreEvent;	// the user logged out
}

/**
 * The properties of the notes view.
 */
interface NotesViewProps extends ComponentProps {
	login: string;						// the logged user
	logout?: EventCallback<CoreEvent>;	// called on the logout
}

/**
 * The notes of the logged user: list, add, delete, word count (direct, or as a task
 * whose progress is shown); reports the logout.
 */
class NotesView extends VBox<NotesViewProps, NotesViewEvents> {
	// the children used after the construction
	declare refs: {
		stats: Label,			// the result of the word count
		form: Form,				// the new note
		title: TextEdit,		// its title
		text: TextArea,			// its text
		list: VBox,				// the notes
		files: FileDialog,		// the file picker of the import
	};

	private _task: string = null;				// the recount task in progress, null when none
	private _progress: ProgressionBox = null;	// its box, null when none

	// task messages received while the recount request runs: the worker may report
	// before the answer gives the id. null when no request runs
	private _early: TaskEvent[] = null;

	/**
	 * Builds the toolbar, the form of a new note and the list, then follows the global
	 * messages.
	 */
	constructor( props: NotesViewProps ) {
		// the logout event, from the props
		super( props );
		this.mapPropEvents( props, "logout" );

		// the toolbar, the form and the list
		this.setContent( [
			new HBox( { cls: "toolbar", content: [
				new Label( { text: `Connecté en tant que ${props.login}` } ),
				new Flex( ),
				this.refs.stats = new Label( { cls: "stats" } ),
				new Button( { label: "Compter les mots", click: ( ) => this._count( ) } ),
				new Button( { label: "Recompter (tâche)", click: ( ) => this._recount( ) } ),
				new Button( { label: "Déconnexion", click: ( ) => this._logout( ) } ),
			] } ),

			this.refs.form = new Form( { cls: "create", content: [
				this.refs.title = new TextEdit( { label: "Titre", name: "title", type: "text", value: "" } ),
				this.refs.text = new TextArea( { label: "Texte" } ),
				new HBox( { content: [
					new Button( { label: "Ajouter la note", click: ( ) => this._add( ) } ),
					new Button( { label: "Importer un fichier texte", click: ( ) => this.refs.files.showDialog( ) } ),
				] } ),
				// the file picker of the browser, hidden: the button above opens it
				this.refs.files = new FileDialog( { accept: ".txt,text/plain", callback: files => this._importFile( files[0] ) } ),
			] } ),

			this.refs.list = new VBox( { cls: "list" } ),
		] );

		// a note was created or deleted, here or by another user; a task progressed
		this.onGlobalEvent( ev => {
			if( ev.msg.startsWith( "note." ) ) {
				this._refresh( ).catch( showError );
			}
			else if( ev.msg.startsWith( "task." ) ) {
				this._onTask( ev.params as TaskEvent );
			}
		} );

		// the notes, at once
		this._refresh( ).catch( showError );
	}

	/**
	 * Rebuilds the list from the notes of the backend; throws when the call fails.
	 */
	private async _refresh( ) {
		// the notes of the backend
		const notes = await server.call<Note[]>( "GET", "/api/notes/all" );

		// a row per note: title, author, delete button
		const rows = notes.map( note => new HBox( { cls: "note", content: [
			new Label( { cls: "title", text: note.title } ),
			new Label( { cls: "author", text: `par ${note.author}` } ),
			new Flex( ),
			new Button( { label: "Supprimer", click: ( ) => this._remove( note ) } ),
		] } ) );

		this.refs.list.setContent( rows );
	}

	/**
	 * Adds the note of the form, then empties the form. The text is read from the
	 * TextArea itself: in x4js 2.3.8, TextArea does not pass its name to its textarea, so
	 * Form.getValues( ) does not see it.
	 */
	private async _add( ) {
		// the title and the text
		const { title } = this.refs.form.getValues( );
		const text = this.refs.text.getText( );

		// sent, then the form emptied; an error is shown
		try {
			await server.call( "POST", "/api/notes/create", { title, text } );
			this.refs.title.setValue( "" );
			this.refs.text.setText( "" );
		}
		catch( e ) {
			showError( e );
		}
	}

	/**
	 * A text file becomes a note, titled by its name: sent as multipart (field "file").
	 */
	private async _importFile( file: File ) {
		// returns when no file was chosen
		if( !file ) {
			return;
		}

		// the multipart body
		const form = new FormData( );
		form.append( "file", file );

		// sent; an error is shown
		try {
			await server.call( "POST", "/api/notes/import", form );
		}
		catch( e ) {
			showError( e );
		}
	}

	/**
	 * Deletes the note. The backend asks for a step-up: server.call asks the password
	 * again.
	 */
	private async _remove( note: Note ) {
		try {
			await server.call( "DELETE", `/api/notes/item/${note.id}` );
		}
		catch( e ) {
			showError( e );
		}
	}

	/**
	 * Counts the words by the worker, shown in the toolbar.
	 */
	private async _count( ) {
		try {
			const stats = await server.call<{ notes: number, words: number, by: string }>( "GET", "/api/notes/stats" );
			this.refs.stats.setText( `${stats.notes} notes, ${stats.words} mots (worker ${stats.by})` );
		}
		catch( e ) {
			showError( e );
		}
	}

	/**
	 * The same count as a task of the worker: the answer gives its id, the progress
	 * comes as global messages (_onTask).
	 */
	private async _recount( ) {
		// the task messages that come before the answer are kept
		this._early = [];

		// the task and its box; an error is shown
		try {
			const { task } = await server.call<{ task: string }>( "POST", "/api/notes/recount" );
			this._task = task;
			this._progress = new ProgressionBox( "Comptage des mots" );
			this._progress.show( );
		}
		catch( e ) {
			showError( e );
		}

		// then the messages kept meanwhile
		const early = this._early;
		this._early = null;
		early.forEach( e => this._onTask( e ) );
	}

	/**
	 * Our recount moves its box; the end of another task (a broadcast task, a recount
	 * started elsewhere) is a notification.
	 */
	private _onTask( e: TaskEvent ) {
		// returns at once while the recount request runs: kept for later
		if( this._early ) {
			this._early.push( e );
			return;
		}

		// returns for another task, shown only at its end, as a notification
		const isOurs = e.task === this._task;
		if( !isOurs ) {
			const isEnd = e.phase === "end";
			if( isEnd ) {
				const mode = e.ok ? "success" : "danger";
				new Notification( { title: "Tâche terminée", text: e.text ?? "", mode } ).display( 4 );
			}

			return;
		}

		// our recount: a step moves the box, the end closes it
		if( e.phase === "step" ) {
			this._progress.setText( e.text ?? "", e.percent ?? 0 );
		}
		else if( e.phase === "end" ) {
			if( e.ok ) {
				this._progress.setText( e.text ?? "", 100 );
			}
			else {
				this._progress.addError( e.text ?? "échec", 100 );
			}

			this._progress.done( );
			this._task = null;
			this._progress = null;
		}
	}

	/**
	 * Ends the session, then reports the logout to the owner.
	 */
	private async _logout( ) {
		await server.logout( );
		this.fire( "logout", {} );
	}
}

// ### Application ##############################################################

/**
 * Owns the views and decides what their events mean. setMainView is called once:
 * the main view takes the whole page and the screens change its content.
 */
class App extends Application {
	private readonly _main = new VBox( { cls: "mainview" } );	// the whole page

	/**
	 * The main view, then the login.
	 */
	constructor( ) {
		super( {} );
		this.setMainView( this._main );
		this._showLogin( );
	}

	/**
	 * The login dialog, over an empty page. Escape closes any dialog: it opens again.
	 */
	private _showLogin( ) {
		// an empty page
		this._main.clearContent( );

		// true once logged: the closing of the dialog then does not open it again
		let logged = false;

		// the form, filled with the admin account
		const form = new Form( { content: [
			new Label( { cls: "hint", text: "admin / admin-demo (tous les droits), reader / reader-demo (lecture seule)" } ),
			new TextEdit( { label: "Identifiant", name: "login", type: "text", value: "admin" } ),
			new TextEdit( { label: "Mot de passe", name: "password", type: "password", value: "admin-demo" } ),
		] } );

		// OK opens the session, then the notes; an error is shown, the dialog stays
		const dialog = new Dialog( {
			title: "Connexion",
			form,
			buttons: ["ok.default"],
			btnclick: async ( ) => {
				const { login, password } = form.getValues( );

				try {
					await server.login( login, password );
					logged = true;
					dialog.close( );
					this._showNotes( login );
				}
				catch( e ) {
					showError( e );
				}
			},
		} );

		// closed without a session: opens again
		dialog.on( "close", ( ) => {
			if( !logged ) {
				asap( ( ) => this._showLogin( ) );
			}
		} );

		dialog.show( );
	}

	/**
	 * The notes of the user, then the sockets of the live events and of the tasks.
	 */
	private _showNotes( login: string ) {
		this._main.setContent( new NotesView( {
			flex: true,
			login,
			logout: ( ) => this._showLogin( ),
		} ) );

		server.openSockets( ).catch( showError );
	}
}

new App( );
