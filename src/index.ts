/**
 *     _____ __
 *    |__   /  / _
 *      /  /  /_| |_
 *     /  /\____   _|
 *    /_____|   |_|
 *
 * @file index.ts
 * @author Etienne Cochard
 *
 * @copyright (c) 2026 R-libre ingenierie
 *
 * Use of this source code is governed by an MIT-style license
 * that can be found in the LICENSE file or at https://opensource.org/licenses/MIT.
 **/

// The main entry of z4js. The database drivers have their own paths, so that a bundle
// embeds only the one imported: @r-libre/z4js/sqlite, @r-libre/z4js/postgresql.

export { HttpError } from "./http-error";
export { Logger, SecurityLog, SECURITY_EVENTS, LOG_LEVELS } from "./logger";
export type { LogLevel, LoggerOptions, SecurityEvent, SecurityLogOptions } from "./logger";
export { Shape, ShapeError, ObjectValidator } from "./shared/shape";
export type { DateFormat } from "./shared/shape";
export * from "./tools";
export { Database, MigrationError } from "./database";
export type { DatabaseOptions, MigrateFailure, MigrateOptions } from "./database";
export type { Db, DbRoot, DbTransaction, Dialect } from "./dialect";
export { Model } from "./model";
export type { ModelOptions } from "./model";
export { Auth } from "./auth";
export type { ApiKeyInfo, AuthOptions, Renewal, SessionTokens, StepUpVerifier } from "./auth";
export type { Group, Identity, RotatedTokens, Session, SessionInfo, SessionStore, StoredSession, UserStore } from "./stores";
export { UserManager } from "./user-manager";
export type { UserManagerOptions } from "./user-manager";
export { SessionManager } from "./session-manager";
export type { SessionManagerOptions } from "./session-manager";
export { hashPassword, verifyPassword, needsRehash } from "./password";
export { RateLimiter } from "./ratelimit";
export { Config, ConfigError } from "./config";
export type { ConfigOptions, NumberOptions, FolderOptions, FileOptions } from "./config";
export { EndPoints, RouteGroup } from "./endpoints";
export { Channel, WSocket, WSData, WSDataError } from "./ws";
export type { WSHandler, WSMessageHandler, WSOptions, WSRouteDef } from "./ws";
export type { Filter, Method, RouteDef, RouteInfo, RouteOptions } from "./endpoints";
export type { Need } from "./rights";
export type { Binary, Ctx, Handler } from "./context";
export { Worker, Workers, WorkerHandle, Progress, runWorker } from "./workers";
export { Tasks, MAX_TASK_TEXT } from "./tasks";
export { UploadedFile } from "./uploads";
export type { FileSpec, FilesOptions } from "./uploads";
export type { TaskMessage, TaskOptions, TaskPhase, TaskReport } from "./tasks";
export type { StartOptions, WorkerLog, WorkerMessage, WorkersOptions, WorkerInfo } from "./workers";
export { Mutex, LockError } from "./mutex";
export { serve } from "./server";
export type { ServeOptions, RunningServer, StaticFolder } from "./server";
export type { ArgType, ArgTypes, EnumMode, ShapeMode, ValueType } from "./params";
