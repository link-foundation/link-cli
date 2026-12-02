// @link-foundation/link-cli-server: the Rust `clink` in JavaScript, as an
// embedded store and as a server. Open a store with `NamedTypesDecorator.open`,
// run queries over it with `QueryProcessor`, wrap it in transactions, version
// control, triggers or permissions, serve it with `LinksServer`, `S3Server`
// or `GraphqlServer`, or run the whole command line with `main`.

export { main, runQueryPipelineWith, openNamedStorage } from './main.js';
export { Cli } from './cli.js';
export { formatErrorReport, reportError } from './error-report.js';
export {
  AddressOverflowError,
  InvalidFormatError,
  LinkError,
  LockError,
  NotFoundError,
  ParseError,
  QueryError,
  StorageError,
  TransactionError,
} from './errors.js';

// The store: links, names, types, Unicode strings, LiNo and store archives.
export { ANY, MAX_ADDRESS, NULL_LINK, link } from './link.js';
export { LinkStorage, sameRevision, storageRevision } from './link-storage.js';
// The file-backed doublets unit store, byte for byte the Rust
// `DoubletsStorage<usize, FileMappedUnitStore<usize>>` (rust/src/doublets_storage.rs).
export { DoubletsStorage } from './doublets-storage.js';
export { UnitStore } from './unit-store.js';
export { AddressType } from './unit-store-memory.js';
export { DoubletsError } from './unit-store-doublets.js';
export { withAutomaticUniquenessAndUsagesResolution } from './unit-store-resolution.js';
export { FileLock, LockMode, lockFilePath } from './storage-lock.js';
export { NamedTypeLinks } from './named-type-links.js';
export { NamedTypesDecorator, makeNamesDatabaseFilename } from './named-types.js';
export { EXTENDS_NAME, ROOT_TYPE_NAME, TypeMarkers, TypesDecorator, ensurePoint } from './types.js';
export { UnicodeStringStorage } from './unicode-string-storage.js';
export { PinnedTypes } from './pinned-types.js';
export { IndexedLinks } from './indexed-links.js';
export { importLinoFile, importLinoText } from './lino-database-input.js';
export {
  exportStore,
  exportStoreFile,
  importStore,
  importStoreFile,
} from './protocol-store-file.js';
export { formatStructure } from './structure-format.js';
export { parseLino } from './parser.js';
export { parseLinoToLinks, LinoParseError } from './protocol-lino-parser.js';

// The query language.
export { QueryProcessor } from './query-processor.js';
export { QueryLimits, QueryOptions } from './query-options.js';
export { LinkReferenceValidator } from './link-reference-validator.js';

// Store policies: undo, transactions, version control, triggers, permissions.
export { LinksUndoLog, UndoableLinksDecorator } from './undoable-links.js';
export { TransactionsDecorator } from './transactions.js';
export { FileTransitionLog } from './transactions-log.js';
export {
  CommitMode,
  INFINITE_RETENTION,
  RowUndoPolicy,
  TransitionKind,
  parseRetentionPolicy,
} from './transactions-types.js';
export {
  DEFAULT_BRANCH_NAME,
  VersionControlDecorator,
  makeVersionControlDatabaseFilename,
} from './version-control.js';
export {
  INTERNAL_NAME_PREFIX,
  PersistentTransformation,
  PersistentTransformationDecorator,
  PersistentTransformationKind,
  PersistentTransformationQuery,
  TriggerStore,
  makeTriggersDatabaseFilename,
} from './persistent-transformations.js';
export {
  AccessPolicy,
  Forbidden,
  LinksTokenTable,
  PermissionAccess,
  PermissionMarkers,
  PermissionPolicy,
  PermissionsDecorator,
} from './permissions.js';

// Triplets over doublets.
export {
  DoubletRole,
  NOTHING_MARKER_NAME,
  PAIR_MARKER_NAME,
  TripletMarkers,
  TripletsOverDoublets,
} from './triplets.js';
export { TripletQuery } from './triplets-restriction.js';
export { processTripletsQuery } from './triplets-query.js';
export { importTripletsLino, tripletsToLino } from './triplets-lino.js';
export { TripletsPermissionsDecorator } from './triplets-permissions.js';

// Serving: the clink protocol over TCP and every IPC endpoint, and GraphQL.
export { LinksServer, ServerOptions, AcceptedProtocols } from './protocol-server.js';
export { LinksSessions } from './protocol-sessions.js';
export { LinksClient } from './protocol-client.js';
export { BinaryLinoProtocol, ProtocolLimits, TextLinoProtocol } from './protocol-protocols.js';
export { BinaryLinoOptions } from './protocol-binary.js';
export { Endpoint, connect, listen, listenAll } from './ipc.js';
export { GraphqlServer } from './graphql-server.js';
export { Settings as GraphqlSettings } from './graphql-execute.js';
export { DeepStore } from './graphql-store.js';

// S3-compatible object storage: the catalog as links, the bytes in a folder
// or in memory, served over HTTP, read from other S3 nodes and replicated.
export { S3Error, WriteCondition } from './s3-store.js';
export { DirectoryBlobStore, MemoryBlobStore } from './s3-blob.js';
export { LinksObjectStore } from './s3-catalog.js';
export { S3ClientStore } from './s3-client.js';
export {
  ASYNC as asyncReplication,
  ReplicatedObjectStore,
  sync as syncReplication,
} from './s3-replicated.js';
export { S3Server, s3Settings } from './s3-server.js';
export { apiSettings as s3ApiSettings } from './s3-api.js';
export { Credentials as S3Credentials } from './s3-sigv4.js';
