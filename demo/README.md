# Démo z4js

Une petite application de notes : un backend z4js et un frontend x4js.

- `backend/` : serveur z4js (SQLite, sessions, droits, step-up, WebSocket, workers), construit par `z4js build` (`z4.config.json`).
- `frontend/` : interface x4js, construite par x4js, servie par le backend.

## Ce qu'elle montre

- Configuration par un fichier JSON (`backend/env/dev.json`), dont le dossier sert de référence pour les chemins relatifs.
- Base SQLite créée et migrée au démarrage (`z4_users`, `z4_groups`, `z4_sessions`, `notes`), avec deux comptes :
  - `admin` / `admin-demo` : tous les droits (`*`) ;
  - `reader` / `reader-demo` : lecture seule (`notes/read`).
- Connexion par mot de passe, jetons d'accès et de rafraîchissement, droits vérifiés par `Auth` (`need` des routes). Les comptes sont dans `z4_users` et `z4_groups` (`UserManager`), les sessions dans `z4_sessions` (`SessionManager`) ; une ancienne base de la démo est copiée dans ces tables au premier démarrage.
- Suppression d'une note protégée par un step-up : le mot de passe est redemandé.
- Notifications en direct (WebSocket avec ticket) quand une note est créée ou supprimée.
- Comptage des mots fait par un worker (`stats`), avec un mutex partagé.
- Base ouverte en exclusif hors debug (`exclusive: !config.debug`) : une seconde instance ne démarre pas. En debug, la base reste ouverte aux éditeurs SQL.
- Sauvegarde périodique de la base, sur la connexion principale (`backup.ts`, `backupModel.copyTo`, `vacuum into`) : `data/backup/demo.db`, toutes les `backupMinutes` (1 par défaut), journalisée (`backup.done`). Elle ne passe pas par un worker : en exclusif, aucune autre connexion ne peut ouvrir la base.
- Upload : « Importer un fichier texte » envoie un `.txt` en multipart à `POST /api/notes/import` (droit `notes/create`), qui en fait une note titrée par le nom du fichier ; le fichier n'est pas gardé.
- Progression d'une tâche longue : « Recompter (tâche) » appelle `POST /api/notes/recount` (`202 { task }`), le worker `stats` compte note par note et rapporte sa progression, affichée dans un `ProgressionBox` (socket `/api/tasks`).

## Installation

    cd demo/backend && npm install
    cd demo/frontend && npm install

## Lancement

    cd demo/frontend && npm run build      # frontend/dist
    cd demo/backend && npm run build       # backend/dist (main.js et workers.js)
    cd demo/backend && npm start           # http://127.0.0.1:4400
    cd demo/backend && npm run start:log   # pareil, avec les logs colorés (z4js log)

Pendant le développement, `npm run dev` dans `backend/` reconstruit et relance le serveur à chaque modification.

## Débogage avec VS Code

Configuration de lancement (`.vscode/launch.json`) :

    {
        "type": "node",
        "request": "launch",
        "name": "démo z4js",
        "cwd": "${workspaceFolder}/demo/backend",
        "program": "${workspaceFolder}/demo/backend/dist/main.js",
        "args": ["--config=env/dev.json"],
        "sourceMaps": true,
        "outFiles": ["${workspaceFolder}/demo/backend/dist/**/*.js"]
    }

La configuration est en mode `debug` : un point d'arrêt dans un worker ne le fait pas passer pour mort, et la base n'est pas ouverte en exclusif.
