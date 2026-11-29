using Platform.Data;
using Platform.Data.Doublets;
using QueryProcessor = Foundation.Data.Doublets.Cli.AdvancedMixedQueryProcessor;

namespace Foundation.Data.Doublets.Cli;

internal sealed partial class CliMigrations
{
    private sealed record Image(uint[]? Row, string? Name)
    {
        internal static readonly Image Empty = new(null, null);

        internal bool SameRow(Image other) => Row == other.Row ||
            (Row is not null && other.Row is not null && Row.AsSpan().SequenceEqual(other.Row));

        internal bool Matches(Image other) => SameRow(other) && Name == other.Name;
    }

    private sealed record Change(uint Index, Image Before, Image After);

    private static Dictionary<uint, Image> Capture(TransactionsDecorator tx)
    {
        var any = tx.Constants.Any;
        var snapshot = tx.All(new Link<uint>(any, any, any)).Select(row => new Link<uint>(row))
            .ToDictionary(row => row.Index, row => new Image([row.Source, row.Target], null));
        foreach (var (index, name) in tx.CaptureNames())
            snapshot[index] = snapshot.GetValueOrDefault(index, Image.Empty) with { Name = name };
        return snapshot;
    }

    private static Change[] Diff(Dictionary<uint, Image> before, Dictionary<uint, Image> after) =>
        before.Keys.Concat(after.Keys).Distinct().Order().Select(index =>
            new Change(index, before.GetValueOrDefault(index, Image.Empty), after.GetValueOrDefault(index, Image.Empty)))
            .Where(change => !change.Before.Matches(change.After)).ToArray();

    private static void Reverse(TransactionsDecorator tx, INamedTypesLinks<uint> storage, Applied applied, bool trace)
    {
        var current = Capture(tx);
        foreach (var change in applied.Changes)
            Require(current.GetValueOrDefault(change.Index, Image.Empty).Matches(change.After), $"Rollback conflict at link {change.Index}.");
        if (applied.Down is { } down)
        {
            QueryProcessor.ProcessQuery(storage, new QueryProcessor.Options { Query = down, Trace = trace });
            var after = Capture(tx);
            var touched = applied.Changes.Select(change => change.Index).ToHashSet();
            foreach (var change in Diff(current, after))
                Require(change.Before.Matches(Image.Empty) || touched.Contains(change.Index),
                    $"Explicit rollback would change unrelated link {change.Index}.");
            ProtectReferences(current, after);
            return;
        }

        var desired = new Dictionary<uint, Image>(current);
        foreach (var change in applied.Changes)
        {
            if (change.Before.Matches(Image.Empty)) desired.Remove(change.Index);
            else desired[change.Index] = change.Before;
        }
        ProtectReferences(current, desired);

        foreach (var (index, before, after) in applied.Changes)
        {
            if (!before.SameRow(after) && after.Row is not null) Update(storage, index, 0, 0);
            if (before.Name != after.Name && after.Name is not null) storage.RemoveName(index);
        }
        var any = storage.Constants.Any;
        foreach (var (index, before, after) in applied.Changes)
        {
            if (before.Row is null && after.Row is not null) storage.Delete(new Link<uint>(index, any, any), null);
        }
        foreach (var (index, before, after) in applied.Changes)
        {
            if (before.Row is { } row && !before.SameRow(after)) Update(storage, index, row[0], row[1]);
            if (before.Name is not null && before.Name != after.Name) storage.SetName(index, before.Name);
        }
        Require(Diff(desired, Capture(tx)).Length == 0, "Rollback conflicts with existing links or names.");
    }

    private static void Update(INamedTypesLinks<uint> storage, uint index, uint source, uint target)
    {
        var any = storage.Constants.Any;
        storage.Update(new Link<uint>(index, any, any), new Link<uint>(index, source, target), null);
    }

    private static void ProtectReferences(Dictionary<uint, Image> before, Dictionary<uint, Image> after)
    {
        var removed = before.Where(pair => pair.Value.Row is not null && after.GetValueOrDefault(pair.Key)?.Row is null)
            .Select(pair => pair.Key).ToHashSet();
        foreach (var (index, image) in after)
        {
            if (image.Row is { } row)
                Require(!removed.Contains(row[0]) && !removed.Contains(row[1]),
                    $"Rollback would remove a link still referenced by link {index}.");
        }
    }
}
