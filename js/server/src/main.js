// The `clink` entry point, the port of rust/src/main.rs: parse the command
// line, then serve (`--serve`, `--forward`, `--graphql`, `--s3`), act as a
// client (`--connect`), or open the store -- bare, in transactions or under version
// control -- and run the query pipeline over it, with the trigger, token and
// permission stages around it.
//
// `main(args, io)` returns the exit status instead of exiting, so it can run
// in-process; bin/clink.js exits with it. A failure prints `Error: ` and its
// cause chain on standard error with status 1, as the Rust `main` returning
// an `anyhow::Error` does.
import { existsSync } from 'node:fs';

import { Cli } from './cli.js';
import { loadEnvironmentFiles } from './env-files.js';
import { reportError, writeDiagnosticLine } from './error-report.js';
import { setTrace } from './ipc.js';
import { importLinoFile } from './lino-database-input.js';
import { runGraphqlServer } from './main-graphql.js';
import { requested as s3Requested, serveLinks, serveVolume, usesVolume } from './main-s3.js';
import {
  finish as finishWithTriggers,
  openSideStore,
  persistentTransformationsEnabled,
  resolveSubject,
  runPermittedQuery,
  runTokens,
  triggerCommandCount,
  triggersPath,
} from './main-permissions.js';
import { loadMigrations, migrationsEnabled, migrationsRequested } from './main-migrations.js';
import { makeVersionControlDatabaseFilename } from './version-control.js';
import { runClient, runRelay, runServer } from './main-protocol.js';
import {
  parseCommitMode,
  parseRetention,
  runWithTransactions,
  runWithVc,
} from './main-transactions.js';
import { makeNamesDatabaseFilename, NamedTypesDecorator } from './named-types.js';
import {
  makeLegacyTransitionsFilename,
  makeTransitionsLogFilename,
  openTransitionsJournal,
} from './transactions-journal-file.js';
import { PermissionPolicy } from './permissions.js';
import { exportStoreFile, importStoreFile } from './protocol-store-file.js';
import { QueryProcessor } from './query-processor.js';
import { rustTrim } from './query-parser.js';
import { LockMode } from './storage-lock.js';
import {
  lockOrder,
  lockStatus,
  parseStoreLockOptions,
  StoreLock,
  StoreLockKind,
} from './store-lock.js';

/** `NamedTypesDecorator::new`, with the lookup indexes of `--indexed-lookups` or `--graphql`. */
export function openNamedStorage(path, cli, io = {}) {
  const storage = NamedTypesDecorator.open(path, {
    trace: cli.trace,
    stderr: io.stderr,
  });
  return cli.indexedLookups || cli.graphql ? storage.withIndexedLookups() : storage;
}

/** Imports the store archive of `--import-binary`, then the LiNo file of `--in`. */
export function importInputs(cli, storage) {
  if (cli.binaryInput != null) importStoreFile(storage, cli.binaryInput);
  if (cli.linoInput != null) {
    importLinoFile(storage, cli.linoInput, { maxDepth: cli.linoInputMaxDepth });
  }
}

/** Writes the whole store to the LiNo file of `--out` and the store archive of `--export-binary`. */
export function exportOutputs(cli, storage) {
  if (cli.linoOutput != null) storage.writeLinoOutput(cli.linoOutput);
  if (cli.binaryOutput != null) exportStoreFile(storage, cli.binaryOutput);
}

/**
 * The query pipeline, with a hook that may consume the query before it
 * reaches the `QueryProcessor`: `triggerStage(cli, storage, query)` runs after
 * `--structure` and before the query is processed; `true` ends the run after
 * the outputs are written.
 */
export function runQueryPipelineWith(cli, storage, triggerStage, io = {}) {
  const out = io.stdout ?? process.stdout;
  const err = io.stderr ?? process.stderr;
  if (cli.before) storage.printAllLino(out);
  importInputs(cli, storage);
  if (cli.structure != null) {
    out.write(`${storage.formatStructure(cli.structure)}\n`);
    exportOutputs(cli, storage);
    return;
  }
  const query = cli.query ?? cli.queryArg;
  if (triggerStage(cli, storage, query)) {
    exportOutputs(cli, storage);
    return;
  }
  let changes = [];
  if (query != null && query !== '') {
    const processor = new QueryProcessor(cli.trace, {
      stderr: (message) => writeDiagnosticLine(err, message),
    }).withAutoCreateMissingReferences(cli.autoCreateMissingReferences);
    changes = processor.processQuery(storage, query);
  }
  if (cli.changes) {
    for (const [before, after] of changes) storage.printChangeLino(before, after, out);
  }
  if (cli.after) storage.printAllLino(out);
  exportOutputs(cli, storage);
}

const nonEmpty = (text) => (text == null || rustTrim(text) === '' ? null : rustTrim(text));

/**
 * Runs the invocation over `storage`: the token commands, the server, or the
 * query pipeline, as the subject sees the store when `--permissions` is given.
 */
export async function run(cli, storage, triggerStage, io = {}, mode = LockMode.Exclusive) {
  const out = io.stdout ?? process.stdout;
  const subject = resolveSubject(cli, storage);
  const open = (path) => openNamedStorage(path, cli, io);
  const tokensSource = nonEmpty(cli.tokens);
  let tokens;
  if (tokensSource != null) tokens = { store: openSideStore(cli, tokensSource, open) };
  else if (cli.grantToken != null || cli.revokeToken != null) {
    throw new Error('--grant-token and --revoke-token need --tokens.');
  }
  let policy = null;
  const permissionsSource = nonEmpty(cli.permissions);
  if (permissionsSource != null) {
    // Triggers run below the view, as the store itself.
    if (triggerCommandCount(cli) > 0) {
      throw new Error('--always, --once and --never cannot be used with --permissions.');
    }
    const rules = openSideStore(cli, permissionsSource, open);
    policy =
      rules == null ? PermissionPolicy.inData(storage) : PermissionPolicy.withRules(storage, rules);
  }

  if (cli.grantToken != null || cli.revokeToken != null) {
    runTokens(cli, storage, tokens.store, subject, out);
    return;
  }
  if (s3Requested(cli)) {
    await serveLinks(cli, storage, io);
    return;
  }
  if (cli.serve.length > 0 && cli.graphql) {
    await runGraphqlServer(cli, cli.serve[0], storage, policy, io);
    return;
  }
  if (cli.serve.length > 0) {
    await runServer(cli, storage, policy, subject, tokens, io);
    return;
  }
  const pipeline = (pipelineCli, view, stage) => runQueryPipelineWith(pipelineCli, view, stage, io);
  if (policy == null) pipeline(cli, storage, triggerStage);
  else runPermittedQuery(cli, storage, policy, subject, pipeline);
  if (mode === LockMode.Exclusive) storage.save();
}

/** Opens the sidecar store of the triggers and runs the invocation over `storage`. */
export function finish(cli, storage, io = {}, mode = LockMode.Exclusive) {
  return finishWithTriggers(cli, storage, {
    run: (runCli, runStorage, stage) => run(runCli, runStorage, stage, io, mode),
    openTriggerStore: (path, trace) => NamedTypesDecorator.open(path, { trace, stderr: io.stderr }),
    out: io.stdout ?? process.stdout,
  });
}

/** Opens the store of `--db` and runs the invocation over it. */
export function runBare(cli, io = {}, mode = LockMode.Exclusive) {
  return finish(cli, openNamedStorage(cli.db, cli, io), io, mode);
}

/** Lock the effective paths, including those opened by embedded clients. */
export function lockedStores(cli) {
  const stores = [cli.db];
  const migrations = migrationsEnabled(cli);
  if (cli.transactionsRequested() || migrations) {
    stores.push(cli.transactionsFile ?? makeTransitionsLogFilename(cli.db));
    // Reserve the legacy source before checking whether it needs conversion.
    if (cli.transactionsFile == null) stores.push(makeLegacyTransitionsFilename(cli.db));
  }
  if (cli.vcRequested() || (migrations && existsSync(makeVersionControlDatabaseFilename(cli.db)))) {
    stores.push(cli.vcFile ?? makeVersionControlDatabaseFilename(cli.db));
  }
  if (cli.triggersFile != null || (!cli.embedTriggers && persistentTransformationsEnabled(cli))) {
    stores.push(triggersPath(cli));
  }
  for (const source of [cli.tokens, cli.permissions]) {
    const path = source == null ? '' : rustTrim(source);
    if (path !== '' && path !== 'self') stores.push(path);
  }
  return stores;
}

/**
 * Read-only runs share the lock; anything that may write takes it alone, and
 * so does a first run on a store that does not exist yet, since opening it
 * creates its files.
 */
export function lockMode(cli) {
  const query = cli.query ?? cli.queryArg;
  const tokens = nonEmpty(cli.tokens);
  const readOnly =
    (query == null || query === '') &&
    cli.linoInput == null &&
    cli.binaryInput == null &&
    triggerCommandCount(cli) === 0 &&
    cli.serve.length === 0 &&
    cli.grantToken == null &&
    cli.revokeToken == null &&
    // Opening a permission policy can create marker links in the database.
    nonEmpty(cli.permissions) == null &&
    !cli.transactionsRequested() &&
    !migrationsEnabled(cli) &&
    namedStoreExists(cli.db) &&
    (tokens == null || tokens === 'self' || namedStoreExists(tokens)) &&
    (cli.embedTriggers ||
      !persistentTransformationsEnabled(cli) ||
      namedStoreExists(triggersPath(cli)));
  return readOnly ? LockMode.Shared : LockMode.Exclusive;
}

function namedStoreExists(path) {
  return existsSync(path) && existsSync(makeNamesDatabaseFilename(path));
}

/** Runs `clink` with `args` (without the program name) and resolves its exit status. */
export async function main(args, io = {}) {
  const out = io.stdout ?? process.stdout;
  const err = io.stderr ?? process.stderr;
  try {
    // `Cli::parse` runs `lino_arguments::init()` first: `.lenv`, then `.env`.
    loadEnvironmentFiles({ env: io.env ?? process.env, cwd: io.cwd });
    const parsed = Cli.parse(args);
    if (parsed.kind === 'help') {
      out.write(Cli.helpText());
      return 0;
    }
    if (parsed.kind === 'version') {
      out.write(`${Cli.versionText()}\n`);
      return 0;
    }
    const { cli } = parsed;
    if (triggerCommandCount(cli) > 1) {
      throw new Error('Only one of --always, --once, or --never can be used at a time.');
    }
    if (cli.serve.length > 0 && cli.connect != null) {
      throw new Error('--serve and --connect cannot be used together.');
    }
    if (migrationsRequested(cli) && (cli.forward != null || cli.connect != null)) {
      throw new Error('Migration options apply to local stores.');
    }
    if (cli.trace) setTrace(true);
    if (cli.forward != null) {
      await runRelay(cli, cli.forward, io);
      return 0;
    }
    // The LFS volume of `--s3-volume` is served by the Rust clink as a sidecar.
    if (usesVolume(cli)) {
      await serveVolume(cli, io);
      return 0;
    }
    if (cli.connect != null) {
      if (cli.indexedLookups) {
        throw new Error('--indexed-lookups applies to local stores; enable it on the server.');
      }
      await runClient(cli, cli.connect, io);
      return 0;
    }
    const commitMode = parseCommitMode(cli.commitMode);
    const retention = parseRetention(cli.retention);
    const lockOptions = parseStoreLockOptions(cli.lock, cli.lockTimeout);
    let stores = lockOrder(lockedStores(cli));
    if (cli.lockStatus) {
      out.write(lockStatus(stores));
      return 0;
    }
    // Held until the stores are saved: the whole read-modify-write (#194).
    let mode = lockMode(cli);
    const settings = { ...lockOptions, trace: cli.trace, stderr: err };
    let lock = await StoreLock.acquire(stores, mode, settings);
    try {
      // Recheck auto-detected stores after waiting. Acquire a larger set
      // from scratch so that every writer takes locks in the same order.
      for (;;) {
        const expanded = lockOrder([...stores, ...lockedStores(cli)]);
        if (
          expanded.length === stores.length &&
          (mode === LockMode.Exclusive || lockMode(cli) === mode)
        )
          break;
        stores = expanded;
        lock.release();
        mode = LockMode.Exclusive;
        lock = await StoreLock.acquire(stores, mode, settings);
      }
      if (lockOptions.kind === StoreLockKind.None && migrationsEnabled(cli)) {
        throw new Error('Migrations require a store lock.');
      }
      await runLocked(cli, commitMode, retention, io, mode);
    } finally {
      lock.release();
    }
    return 0;
  } catch (error) {
    reportError(error, err);
    return 1;
  }
}

/** Opens the store -- bare, in transactions or under version control -- and runs the invocation. */
async function runLocked(cli, commitMode, retention, io, mode) {
  const err = io.stderr ?? process.stderr;
  const migrations = loadMigrations(cli);
  const context = {
    migrations,
    finish: (finishCli, storage) => finish(finishCli, storage, io),
    openNamedStorage: (path, openCli) => openNamedStorage(path, openCli, io),
    openJournal: (database, explicit) =>
      openTransitionsJournal(database, explicit, { trace: cli.trace, stderr: err }),
    out: io.stdout ?? process.stdout,
    err,
  };
  const versioned =
    cli.vcRequested() ||
    (migrations !== null && existsSync(makeVersionControlDatabaseFilename(cli.db)));
  if (versioned) await runWithVc(cli, commitMode, retention, context);
  else if (cli.transactionsRequested() || migrations !== null)
    await runWithTransactions(cli, commitMode, retention, context);
  else await runBare(cli, io, mode);
}
