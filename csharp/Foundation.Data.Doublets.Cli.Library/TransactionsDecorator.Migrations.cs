using System.Numerics;

namespace Foundation.Data.Doublets.Cli;

public partial class TransactionsDecorator<TLinkAddress> where TLinkAddress : IUnsignedNumber<TLinkAddress>
{
    private const string MigrationPrefix = "__transactions:migrations:";
    private const string MigrationCheckpoint = "checkpoint";

    /// <summary>The latest committed migration state, independent of row retention.</summary>
    public string? ReadMigrationState()
    {
        lock (_lock)
        {
            string? state = null;
            foreach (var entry in _logStore.ReadLogEntries())
            {
                if (!entry.StartsWith(MigrationPrefix, StringComparison.Ordinal)) continue;
                var end = entry.IndexOf(':', MigrationPrefix.Length);
                if (end < 0) continue;
                var owner = entry.AsSpan(MigrationPrefix.Length, end - MigrationPrefix.Length);
                if (owner.SequenceEqual(MigrationCheckpoint)
                    || (Guid.TryParseExact(owner, "N", out var id) && _committed.Contains(id)))
                    state = entry[(end + 1)..];
            }
            return state;
        }
    }

    /// <summary>Attaches a serialized state to the currently open transaction.</summary>
    public void StageMigrationState(string state)
    {
        lock (_lock)
        {
            EnsureWriteAllowedLocked();
            var owner = _current ?? throw new InvalidOperationException("Migration state requires an open transaction.");
            if (state.AsSpan().IndexOfAny('\r', '\n', '\0') >= 0)
                throw new InvalidDataException("Invalid migration state line.");
            AppendJournalEntry($"{MigrationPrefix}{owner.Id:N}:{state}");
        }
    }
}
