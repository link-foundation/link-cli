using System.CommandLine;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.Json.Serialization;
using Link.Foundation.Links.Notation;
using QueryProcessor = Foundation.Data.Doublets.Cli.AdvancedMixedQueryProcessor;

namespace Foundation.Data.Doublets.Cli;

internal sealed partial class CliMigrations
{
    private static readonly JsonSerializerOptions Json = new()
    {
        PropertyNamingPolicy = JsonNamingPolicy.CamelCase,
        UnmappedMemberHandling = JsonUnmappedMemberHandling.Disallow
    };

    private readonly Option<string?> _migrate = new("--migrate")
    {
        Description = "List, plan, apply up, or apply down (list|plan|up|down)"
    };
    private readonly Option<string?> _manifest = new("--migrations")
    {
        Description = "Ordered migration manifest (default: <db>.migrations.json)"
    };
    private readonly Option<string?> _mode = new("--migration-mode")
    {
        Description = "On open: manual (default), auto-up, or auto-down"
    };
    private readonly Option<string?> _target = new("--migration-target")
    {
        Description = "Target migration ID, base, or latest"
    };

    internal void AddTo(RootCommand command)
    {
        foreach (var option in new[] { _migrate, _manifest, _mode, _target })
            command.Options.Add(option);
    }

    internal Options Read(ParseResult parsed, string db) => new(db,
        parsed.GetValue(_migrate), parsed.GetValue(_manifest), parsed.GetValue(_mode), parsed.GetValue(_target));

    internal sealed record Options(string Db, string? Command, string? File, string? Mode, string? Target)
    {
        internal string Marker => Db + ".migrations.active";
        private string ManifestPath => File ?? Db + ".migrations.json";
        internal bool Requested => Command is not null || File is not null || Mode is not null || Target is not null;
        internal bool Enabled => Requested || System.IO.File.Exists(Marker) || System.IO.File.Exists(ManifestPath);

        internal Runner? Load(string? transactionsFile, bool movesBranches)
        {
            if (!Enabled) return null;
            Require(transactionsFile is null, "Migrations require the default transitions journal.");
            Require(!movesBranches, "Checkout and branch switching are unavailable on a store with migrations.");
            Require(Command is null || Mode is null, "Use either --migrate or --migration-mode.");
            Require(!System.IO.File.Exists(Marker) || System.IO.File.Exists(TransitionsJournal.MakeTransitionsLogFilename(Db)),
                "The managed store is missing its transitions journal.");

            var action = Command switch
            {
                "list" => Action.List,
                "plan" => Action.Plan,
                "up" => Action.Up,
                "down" => Action.Down,
                null => Mode switch
                {
                    null or "manual" => Action.Manual,
                    "auto-up" => Action.Up,
                    "auto-down" => Action.Down,
                    _ => throw new InvalidDataException("Use --migration-mode manual, auto-up, or auto-down.")
                },
                _ => throw new InvalidDataException("Use --migrate list, plan, up, or down.")
            };
            Require(action != Action.List || Target is null, "--migration-target is unavailable with --migrate list.");
            var definitions = JsonSerializer.Deserialize<Definition[]>(System.IO.File.ReadAllBytes(ManifestPath), Json)
                ?? throw new InvalidDataException("Invalid migration manifest.");
            var manifest = new List<Identity>(definitions.Length);
            var used = new HashSet<string>(StringComparer.Ordinal);
            foreach (var definition in definitions)
            {
                Require(definition is not null, "Invalid migration definition.");
                var id = definition!.Id;
                Require(id is { Length: > 0 } && char.IsAsciiLetterOrDigit(id[0]) && id is not ("base" or "latest")
                    && id.All(c => char.IsAsciiLetterOrDigit(c) || "._-".Contains(c)) && used.Add(id), $"Invalid or duplicate migration ID '{id}'.");
                Require(ValidQuery(definition.Up) && (definition.Down is null || ValidQuery(definition.Down)),
                    $"Empty or invalid query in migration '{id}'.");
                var bytes = Encoding.UTF8.GetBytes(definition.Up + "\0" + definition.Down);
                var checksum = Convert.ToHexStringLower(SHA256.HashData(bytes));
                Require(definition.Checksum is null || definition.Checksum == checksum, $"Checksum mismatch for migration '{id}'.");
                manifest.Add(new Identity(id, checksum));
            }
            return new Runner(this, action, definitions, manifest);
        }
    }

    internal enum Action { List, Plan, Up, Down, Manual }

    internal sealed record Definition(string Id, string Up, string? Down, string? Checksum);
    internal sealed record Identity(string Id, string Checksum);
    private sealed record Applied(string? Down, Change[] Changes);
    private sealed record State(int Version, List<Identity> Known, List<Applied> Applied);

    internal sealed class Runner(Options options, Action action, Definition[] definitions, List<Identity> manifest)
    {
        internal bool Run(TransactionsDecorator tx, INamedTypesLinks<uint> storage, Func<ITransaction<uint>> begin, bool trace)
        {
            var terminal = options.Command is not null;
            var payload = tx.ReadMigrationState();
            var state = payload is null
                ? new State(1, [], [])
                : JsonSerializer.Deserialize<State>(payload, Json) ?? throw new InvalidDataException("Invalid migration history.");
            Require(state.Version == 1 && state.Known is not null && state.Applied is not null
                && state.Applied.Count <= state.Known.Count, "Invalid migration history.");
            var known = state.Known!;
            var applied = state.Applied!;
            foreach (var (previous, supplied) in known.Zip(manifest))
            {
                Require(previous == supplied,
                    $"Migration manifest diverges at '{previous.Id}'. IDs, order and checksums are immutable.");
            }
            var pinned = known.Count;
            known.AddRange(manifest.Skip(pinned));
            var current = applied.Count;
            if (action == Action.List)
            {
                for (var index = 0; index < known.Count; index++)
                    Print(index < current ? "applied" : "pending", known[index]);
                return true;
            }

            var target = options.Target switch
            {
                "base" => 0,
                "latest" => manifest.Count,
                null => action == Action.Down && terminal ? Math.Max(0, current - 1) : manifest.Count,
                var id => known.FindIndex(entry => entry.Id == id) + 1
            };
            Require(target != 0 || options.Target is null or "base" or "latest", $"Unknown migration target '{options.Target}'.");
            if (action == Action.Plan)
            {
                if (current < target) RequireForwardDefinitions(target);
                for (var index = current; index < target; index++) Print("up", known[index]);
                for (var index = current - 1; index >= target; index--) Print("down", known[index]);
                return true;
            }

            if (target == current) return terminal;
            Require(action != Action.Manual,
                "Migration required. Run --migrate plan, then --migrate up or down to the configured target.");
            Require((target > current) == (action == Action.Up), "The migration target is in the opposite direction.");
            if (target > current) RequireForwardDefinitions(target);

            using (FileTransitionLog.Open(options.Marker)) { }
            var oldMode = tx.CommitMode;
            tx.CommitMode = CommitMode.Sync;
            try
            {
                using var transaction = begin();
                try
                {
                    for (var index = current; index < target; index++)
                    {
                        var definition = definitions[index];
                        var before = Capture(tx);
                        try
                        {
                            QueryProcessor.ProcessQuery(storage, new QueryProcessor.Options { Query = definition.Up, Trace = trace });
                        }
                        catch (Exception cause) when (IsMigrationError(cause))
                        {
                            throw new InvalidDataException($"Applying migration '{definition.Id}'. {cause.Message}", cause);
                        }
                        var changes = Diff(before, Capture(tx));
                        Require(definition.Down is not null || !changes.Any(change => change.Before.Row is not null && change.After.Row is null),
                            $"Migration '{definition.Id}' removes existing links and requires an explicit down query.");
                        applied.Add(new Applied(definition.Down, changes));
                    }
                    for (var index = current - 1; index >= target; index--)
                    {
                        try
                        {
                            Reverse(tx, storage, applied[index], trace);
                        }
                        catch (Exception cause) when (IsMigrationError(cause))
                        {
                            throw new InvalidDataException($"Reversing migration '{known[index].Id}'. {cause.Message}", cause);
                        }
                        applied.RemoveAt(index);
                    }
                    var retain = Math.Max(pinned, target);
                    known.RemoveRange(retain, known.Count - retain);
                    tx.StageMigrationState(JsonSerializer.Serialize(state, Json));
                }
                catch
                {
                    transaction.Rollback();
                    throw;
                }
                transaction.Commit();
            }
            finally
            {
                tx.CommitMode = oldMode;
            }
            return terminal;
        }

        private void RequireForwardDefinitions(int target) =>
            Require(target <= definitions.Length, "The manifest is missing forward migrations for the target.");

        private static void Print(string operation, Identity entry) =>
            Console.WriteLine($"{operation}\t{entry.Id}\t{entry.Checksum}");
    }

    internal static bool IsMigrationError(Exception error) =>
        error is InvalidDataException or IOException or UnauthorizedAccessException or JsonException
            or ParseException or InvalidOperationException or ArgumentException;

    private static bool ValidQuery(string? query) => !string.IsNullOrWhiteSpace(query) && !query.Contains('\0');

    private static void Require(bool condition, string message)
    {
        if (!condition) throw new InvalidDataException(message);
    }
}
