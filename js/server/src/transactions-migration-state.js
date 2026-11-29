// Migration state is visible only after its row transaction commits.
const PREFIX = '__transactions:migrations:';
const CHECKPOINT = 'checkpoint';

export function migrationState(tx) {
  let state = null;
  for (const entry of tx.transitionLog.readLogEntries()) {
    if (!entry.startsWith(PREFIX)) continue;
    const end = entry.indexOf(':', PREFIX.length);
    if (end < 0) continue;
    const owner = entry.slice(PREFIX.length, end);
    if (
      owner === CHECKPOINT ||
      (/^[0-9a-f]{32}$/.test(owner) && tx.committed.has(BigInt(`0x${owner}`)))
    ) {
      state = entry.slice(end + 1);
    }
  }
  return state;
}

export function stageMigrationState(tx, state) {
  tx.ensureWriteAllowed();
  const owner = tx.current?.id;
  if (owner === undefined) throw new Error('Migration state requires an open transaction.');
  if (/[\r\n\0]/.test(state)) throw new Error('Invalid migration state line.');
  tx.appendJournalEntry(`${PREFIX}${owner.toString(16).padStart(32, '0')}:${state}`);
}

export function compactMigrationState(tx, entries) {
  const state = migrationState(tx);
  if (state !== null) entries.push(`${PREFIX}${CHECKPOINT}:${state}`);
}
