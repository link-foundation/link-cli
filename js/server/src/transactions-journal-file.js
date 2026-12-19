// The append-only journal file `clink` keeps next to its database (issue
// #195), and the one-time import of the older links-backed journal:
// rust/src/transactions/journal_file.rs.
//
// Older versions stored each journal entry as the name of a fresh link in
// `<db>.transitions.links` (plus `<db>.transitions.names.links`). Every
// invocation re-read that whole store and rewrote it on save, so each write
// got slower as the history grew. The journal is now a plain text file,
// `<db>.transitions.log`, that a write appends to.
//
// Opening the journal imports a legacy store once: its entries are written to
// a temporary file that is synced and renamed into place before the legacy
// files are removed, so a crash leaves either the legacy store or a complete
// journal. An explicit `--transactions-file` that still holds a links store
// is converted in place the same way.
import { writeDiagnosticLine } from './error-report.js';
import { closeSync, existsSync, fsyncSync, readSync, renameSync, writeFileSync } from 'node:fs';

import { InvalidFormatError } from './errors.js';
import { lockOrder } from './store-lock.js';
import { makeNamesDatabaseFilename, NamedTypesDecorator } from './named-types.js';
import { openFileSync } from './open-file.js';
import { compactionPath, FileTransitionLog, removeFile } from './transactions-log.js';
import { parseJournal } from './transactions-recovery.js';
import { io, NamedTransitionLog, syncParentDirectory } from './transactions-storage.js';
import { makeLegacyTransitionsFilename, makeTransitionsLogFilename } from './transactions-types.js';

/** Every journal entry starts with this, so a journal file does too. */
const ENTRY_PREFIX = Buffer.from('__transactions:');

/**
 * Whether `path` holds something other than a text journal: a non-empty
 * file whose first bytes are not (a prefix of) the journal entry prefix.
 */
export function isLinksJournal(path) {
  if (!existsSync(path)) return false;
  const head = Buffer.alloc(ENTRY_PREFIX.length);
  const length = io(() => {
    const fd = openFileSync(path, 'r');
    try {
      return readSync(fd, head, 0, head.length, 0);
    } finally {
      closeSync(fd);
    }
  });
  return length > 0 && !ENTRY_PREFIX.subarray(0, length).equals(head.subarray(0, length));
}

/** Removes `path` when it exists. */
const removeIfExists = (path) => io(() => removeFile(path));

/**
 * Copies every entry of the links-backed journal at `legacy` into the text
 * journal at `target`, then removes the legacy store. Returns whether
 * anything was imported.
 *
 * When `target` already exists (a crash after publishing it), the legacy
 * store is removed only if a valid `target` starts with all its entries.
 */
export function importLinksJournal(legacy, target, options = {}) {
  const { journal, imported } = importAndOpen(legacy, target, options);
  journal.close();
  return imported;
}

// Keep the first open handle. Reopening after cleanup would hide a repair
// made while checking an interrupted import.
function importAndOpen(legacy, target, options) {
  const { trace = false, stderr = process.stderr } = options;
  const names = makeNamesDatabaseFilename(legacy);
  // Opening a missing names store would create it and make every entry
  // appear to be present in any target, even an empty one.
  if (!existsSync(names)) throw new InvalidFormatError('missing legacy journal names store');
  const store = NamedTypesDecorator.open(legacy, { namesDatabasePath: names });
  const { entries, rowCount } = new NamedTransitionLog(
    store.withIndexedLookups(),
  ).readNamedEntries();
  if (
    entries.length === 0 ||
    entries.length !== rowCount ||
    entries.some((entry) => !entry || /[\n\r\0]/.test(entry))
  ) {
    throw new InvalidFormatError('invalid legacy journal entries');
  }
  // Replay ignores unknown names. Require evidence of an actual journal
  // before conversion or cleanup can remove a links store.
  const { sequence, lastDecision, images } = parseJournal(entries);
  if (
    !entries[0].startsWith('__transactions:') ||
    (sequence === 0n && lastDecision === null && images.length === 0)
  ) {
    throw new InvalidFormatError('unrecognized legacy journal');
  }
  const inPlace = legacy === target;
  if (!inPlace && existsSync(target)) {
    const journal = openTextJournal(target, options);
    try {
      const current = journal.readLogEntries();
      if (entries.every((entry, index) => current[index] === entry)) {
        parseJournal(current);
        removeIfExists(legacy);
        removeIfExists(names);
      } else if (trace) {
        writeDiagnosticLine(
          stderr,
          `[Transactions] Kept legacy journal ${legacy}: ${target} already exists.`,
        );
      }
      return { journal, imported: false };
    } catch (error) {
      journal.close();
      throw error;
    }
  }
  const temporary = `${target}.import`;
  io(() => {
    const fd = openFileSync(temporary, 'w');
    try {
      writeFileSync(fd, entries.map((entry) => `${entry}\n`).join(''));
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(temporary, target);
  });
  syncParentDirectory(target);
  if (!inPlace) removeIfExists(legacy);
  removeIfExists(names);
  const journal = openTextJournal(target, options); // syncs the directory entries
  if (trace) {
    writeDiagnosticLine(
      stderr,
      `[Transactions] Imported ${entries.length} entries from legacy journal ${legacy} into ${target}.`,
    );
  }
  return { journal, imported: true };
}

/**
 * `open_transitions_journal`: opens the journal of `database` (`explicit`
 * when given, the conventional `<stem>.transitions.log` otherwise),
 * importing a legacy links-backed journal first.
 */
export function openTransitionsJournal(database, explicit, options = {}) {
  let path;
  if (explicit != null) {
    // Open removes a stale compaction copy. Legacy import writes a temporary
    // file and removes the old names store after publication.
    const legacy = isLinksJournal(explicit);
    const paths = [
      database,
      makeNamesDatabaseFilename(database),
      explicit,
      compactionPath(explicit),
    ];
    if (legacy) paths.push(`${explicit}.import`, makeNamesDatabaseFilename(explicit));
    if (lockOrder(paths).length !== paths.length) {
      throw new InvalidFormatError('transactions file overlaps database or names store');
    }
    if (legacy) return importAndOpen(explicit, explicit, options).journal;
    path = explicit;
  } else {
    path = makeTransitionsLogFilename(database);
    const legacy = makeLegacyTransitionsFilename(database);
    if (existsSync(legacy)) return importAndOpen(legacy, path, options).journal;
  }
  return openTextJournal(path, options);
}

function openTextJournal(path, options) {
  const journal = FileTransitionLog.open(path);
  const { trace = false, stderr = process.stderr } = options;
  if (trace && journal.repairedBytes !== 0) {
    writeDiagnosticLine(
      stderr,
      `[Transactions] Repaired ${path}: discarded ${journal.repairedBytes} torn bytes.`,
    );
  }
  return journal;
}

export { makeLegacyTransitionsFilename, makeTransitionsLogFilename };
