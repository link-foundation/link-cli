using System.Text;
using Platform.Data;
using Platform.Data.Doublets;

namespace Foundation.Data.Doublets.Cli;

/// <summary>
/// The append-only journal file <c>clink</c> keeps next to its database
/// (issue #195), and the one-time import of the older links-backed journal:
/// rust/src/transactions/journal_file.rs.
/// </summary>
/// <remarks>
/// Older versions stored each journal entry as the name of a fresh link in
/// <c>&lt;db&gt;.transitions.links</c> (plus
/// <c>&lt;db&gt;.transitions.names.links</c>). Every invocation re-read that
/// whole store, so each write got slower as the history grew. The journal is
/// now a plain text file, <c>&lt;db&gt;.transitions.log</c>, that a write
/// appends to. Opening the journal imports a legacy store once: its entries
/// are written to a temporary file that is synced and renamed into place
/// before the legacy files are removed, so a crash leaves either the legacy
/// store or a complete journal. An explicit <c>--transactions-file</c> that
/// still holds a links store is converted in place the same way.
/// </remarks>
public static class TransitionsJournal
{
    /// <summary>Every journal entry starts with this, so a journal file does too.</summary>
    private static readonly byte[] EntryPrefix = Encoding.ASCII.GetBytes("__transactions:");

    /// <summary>Conventional journal path: <c>&lt;stem&gt;.transitions.log</c> next to the database.</summary>
    public static string MakeTransitionsLogFilename(string databaseFilename) => Sibling(databaseFilename, "transitions.log");

    /// <summary>Path of the links-backed journal older versions kept: <c>&lt;stem&gt;.transitions.links</c>.</summary>
    public static string MakeLegacyTransitionsFilename(string databaseFilename) => Sibling(databaseFilename, "transitions.links");

    private static string Sibling(string path, string suffix)
    {
        ArgumentNullException.ThrowIfNull(path);
        var name = $"{Path.GetFileNameWithoutExtension(path)}.{suffix}";
        return Path.Combine(Path.GetDirectoryName(path) ?? string.Empty, name);
    }

    /// <summary>
    /// Opens the journal of <paramref name="database"/>: <paramref name="explicitPath"/>
    /// when given, the conventional <c>&lt;stem&gt;.transitions.log</c> otherwise,
    /// importing a legacy links-backed journal first.
    /// </summary>
    public static FileTransitionLog Open(string database, string? explicitPath, bool trace = false)
    {
        string path;
        if (!string.IsNullOrWhiteSpace(explicitPath))
        {
            // Open removes a stale compaction copy. Legacy conversion also
            // writes an import file and deletes the old names store.
            var legacy = IsLinksJournal(explicitPath);
            List<string> paths = [database, NamedTypesDecorator<uint>.MakeNamesDatabaseFilename(database),
                explicitPath, FileTransitionLog.CompactionPath(explicitPath)];
            if (legacy)
            {
                paths.Add(explicitPath + ".import");
                paths.Add(NamedTypesDecorator<uint>.MakeNamesDatabaseFilename(explicitPath));
            }
            if (StoreLock.LockOrder(paths).Count != paths.Count)
                throw new InvalidDataException("transactions file overlaps database or names store");
            if (legacy) return ImportAndOpen(explicitPath, explicitPath, trace).Journal;
            path = explicitPath;
        }
        else
        {
            path = MakeTransitionsLogFilename(database);
            var legacy = MakeLegacyTransitionsFilename(database);
            if (File.Exists(legacy)) return ImportAndOpen(legacy, path, trace).Journal;
        }
        return OpenTextJournal(path, trace);
    }

    private static FileTransitionLog OpenTextJournal(string path, bool trace)
    {
        var journal = FileTransitionLog.Open(path);
        if (trace && journal.RepairedBytes != 0)
        {
            DiagnosticOutput.WriteErrorLine($"[Transactions] Repaired {path}: discarded {journal.RepairedBytes} torn bytes.");
        }
        return journal;
    }

    /// <summary>
    /// Whether <paramref name="path"/> holds something other than a text
    /// journal: a non-empty file whose first bytes are not (a prefix of) the
    /// journal entry prefix.
    /// </summary>
    public static bool IsLinksJournal(string path)
    {
        if (!File.Exists(path)) return false;
        var head = new byte[EntryPrefix.Length];
        int length;
        using (var file = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete))
        {
            length = file.ReadAtLeast(head, head.Length, throwOnEndOfStream: false);
        }
        return length > 0 && !EntryPrefix.AsSpan(0, length).SequenceEqual(head.AsSpan(0, length));
    }

    /// <summary>
    /// Copies every entry of the links-backed journal at <paramref name="legacy"/>
    /// into the text journal at <paramref name="target"/>, then removes the
    /// legacy store. Returns whether anything was imported.
    /// </summary>
    /// <remarks>
    /// When <paramref name="target"/> already exists (a crash after
    /// publishing it), the legacy store is removed only if a valid
    /// <paramref name="target"/> starts with all its entries.
    /// </remarks>
    public static bool ImportLinksJournal(string legacy, string target, bool trace = false)
    {
        var (journal, imported) = ImportAndOpen(legacy, target, trace);
        journal.Dispose();
        return imported;
    }

    // Keep the first open handle. Reopening after cleanup would hide a repair
    // made while checking an interrupted import.
    private static (FileTransitionLog Journal, bool Imported) ImportAndOpen(string legacy, string target, bool trace)
    {
        var names = NamedTypesDecorator<uint>.MakeNamesDatabaseFilename(legacy);
        IReadOnlyList<string> entries;
        // Open a private view so a failed import never initializes a missing
        // names store or converts the input to a different file format.
        if (!File.Exists(names)) throw new InvalidDataException("missing legacy journal names store");
        using (var store = NamedTypesDecorator<uint>.OpenReadOnly(legacy, trace))
        {
            entries = new NamedTypesTransitionLog<uint>(store, flush: null).ReadLogEntries();
            // The general reader skips unnamed rows. Import deletes its source,
            // so it needs a nonempty name for every legacy row.
            var any = store.Constants.Any;
            if (entries.Count == 0 || entries.Count != store.Count(any, any, any))
                throw new InvalidDataException("missing legacy journal entries");
        }
        if (entries.Any(entry => entry.AsSpan().IndexOfAny('\n', '\r', '\0') >= 0))
            throw new InvalidDataException("invalid legacy journal entries");
        TransactionsDecorator<uint>.ValidateImport(entries);
        var inPlace = string.Equals(Path.GetFullPath(legacy), Path.GetFullPath(target), StringComparison.Ordinal);
        if (!inPlace && File.Exists(target))
        {
            var existing = OpenTextJournal(target, trace);
            try
            {
                var current = existing.ReadLogEntries();
                if (current.Take(entries.Count).SequenceEqual(entries, StringComparer.Ordinal))
                {
                    TransactionsDecorator<uint>.ValidateImport(current);
                    File.Delete(legacy);
                    File.Delete(names);
                }
                else if (trace)
                {
                    DiagnosticOutput.WriteLine($"[Transactions] Kept legacy journal {legacy}: {target} already exists.");
                }
                return (existing, false);
            }
            catch
            {
                existing.Dispose();
                throw;
            }
        }
        var temporary = target + ".import";
        using (var file = new FileStream(temporary, FileMode.Create, FileAccess.Write, FileShare.None))
        {
            var contents = new StringBuilder();
            foreach (var entry in entries) contents.Append(entry).Append('\n');
            file.Write(new UTF8Encoding(false).GetBytes(contents.ToString()));
            file.Flush(flushToDisk: true);
        }
        File.Move(temporary, target, overwrite: true);
        FileTransitionLog.SyncParentDirectory(target);
        if (!inPlace) File.Delete(legacy);
        File.Delete(names);
        var journal = OpenTextJournal(target, trace); // syncs the directory entries
        if (trace)
        {
            DiagnosticOutput.WriteLine($"[Transactions] Imported {entries.Count} entries from legacy journal {legacy} into {target}.");
        }
        return (journal, true);
    }
}
