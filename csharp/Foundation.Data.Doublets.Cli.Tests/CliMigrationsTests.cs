using System.CommandLine;
using System.Text.Json;

namespace Foundation.Data.Doublets.Cli.Tests;

public class CliMigrationsTests
{
    private const string Rename = "(((task: key value)) ((job: key value)))";
    private const string Backfill = "(() ((backfill: value key)))";
    private const string Remove = "(((job: key value)) ())";
    private const string Restore = "(() ((job: key value)))";

    private sealed class Store : IDisposable
    {
        private readonly DirectoryInfo _directory = Directory.CreateTempSubdirectory("clink-migrations-");
        internal string Db => Path.Combine(_directory.FullName, "state.links");
        internal string Journal => Path.Combine(_directory.FullName, "state.transitions.log");

        internal async Task Seed()
        {
            var input = Path.Combine(AppContext.BaseDirectory, "bootstrap.lino");
            await Ok("--transactions", "--in", input);
        }

        internal void Manifest(params object[] entries) =>
            File.WriteAllText(Db + ".migrations.json", JsonSerializer.Serialize(entries));

        internal async Task<string> Ok(params string[] args)
        {
            var result = await Clink.RunAsync(["--db", Db, .. args]);
            Clink.AssertSucceeded(result);
            return result.Stdout;
        }

        internal async Task Fails(string message, params string[] args)
        {
            var result = await Clink.RunAsync(["--db", Db, .. args]);
            Assert.Equal(1, result.ExitCode);
            Assert.Contains(message, result.Stderr);
        }

        public void Dispose() => _directory.Delete(recursive: true);
    }

    [Fact]
    public async Task BootstrapExampleResolvesBothPointsAndTheTask()
    {
        using var store = new Store();
        await store.Seed();
        var links = await store.Ok("--after");
        Assert.Equal("(key: key key)\n(value: value value)\n(task: key value)", links.Trim());
    }

    [Fact]
    public async Task MigrationsSurviveRetentionAndPreserveLaterWrites()
    {
        using var store = new Store();
        await store.Seed();
        var rename = new { id = "rename", up = Rename };
        store.Manifest(rename, new { id = "backfill", up = Backfill });
        Assert.StartsWith("pending\trename\t", await store.Ok("--migrate", "list"));
        Assert.Contains("up\tbackfill\t", await store.Ok("--migrate", "plan"));
        await store.Fails("Migration required", "--after");
        await store.Ok("--migrate", "up", "--migration-target", "rename");
        var all = await store.Ok("--migration-mode", "auto-up", "--after");
        Assert.Contains("(job: key value)", all);
        Assert.Contains("(backfill: value key)", all);
        Assert.Empty(await store.Ok("--migrate", "up"));

        await File.AppendAllTextAsync(store.Journal, string.Concat(Enumerable.Repeat("__transactions:sequence:20\n", 300)));
        await store.Ok("--retention", "sized:1", "(() ((later: job job)))");
        Assert.Contains("__transactions:migrations:checkpoint:", await File.ReadAllTextAsync(store.Journal));
        store.Manifest(rename);
        var older = await store.Ok("--migration-mode", "auto-down", "--after");
        Assert.Contains("(later: job job)", older);
        Assert.DoesNotContain("(backfill:", older);
        await store.Ok("--migrate", "down");
        Assert.Contains("(later: task task)", await store.Ok("--migration-target", "base", "--after"));
        store.Manifest(new { id = "rename", up = Rename + " " });
        await store.Fails("immutable", "--migrate", "list");
    }

    [Fact]
    public async Task FailedRangeAndConflictingInverseLeaveRowsAndHistoryUnchanged()
    {
        using var store = new Store();
        await store.Seed();
        var rename = new { id = "rename", up = Rename };
        store.Manifest(rename, new { id = "remove", up = Remove });
        await store.Fails("explicit down query", "--migrate", "up");
        Assert.StartsWith("pending\trename\t", await store.Ok("--migrate", "list"));
        Assert.Contains("(task: key value)", await store.Ok("--migration-target", "base", "--after"));

        store.Manifest(rename, new { id = "remove", up = Remove, down = Restore });
        await store.Ok("--migrate", "up");
        store.Manifest(rename);
        Assert.Contains("(job: key value)", await store.Ok("--migration-mode", "auto-down", "--after"));
        await store.Ok("(((job: key value)) ((changed: key value)))");
        await store.Fails("Rollback conflict", "--migrate", "down");
        Assert.Contains("(changed: key value)", await store.Ok("--after"));
        Assert.StartsWith("applied\trename\t", await store.Ok("--migrate", "list"));
    }

    [Fact]
    public async Task ValidatesMigrationOptionsAndRequiresTheOriginalJournal()
    {
        using var store = new Store();
        await store.Seed();
        var rename = new { id = "rename", up = Rename };
        store.Manifest(rename);
        await store.Fails("Migration options apply to local stores.", "--connect", "local", "--migrate", "up");
        await store.Fails("Migrations require a store lock.", "--no-lock", "--migrate", "up");
        await store.Fails("Migrations require the default transitions journal.", "--transactions-file", store.Journal, "--migrate", "up");
        await store.Fails("Checkout and branch switching are unavailable", "--checkout", "before");
        await store.Fails("Use --migrate list, plan, up, or down.", "--migrate", "invalid");
        await store.Fails("Use --migration-mode manual, auto-up, or auto-down.", "--migration-mode", "invalid");
        await store.Fails("Use either --migrate or --migration-mode.", "--migrate", "up", "--migration-mode", "manual");
        await store.Fails("--migration-target is unavailable with --migrate list.", "--migrate", "list", "--migration-target", "latest");
        await store.Fails("Unknown migration target 'missing'.", "--migrate", "plan", "--migration-target", "missing");
        await store.Fails("The migration target is in the opposite direction.", "--migrate", "down", "--migration-target", "latest");

        store.Manifest(rename, rename);
        await store.Fails("Invalid or duplicate migration ID 'rename'.", "--migrate", "list");
        store.Manifest(new { rename.id, rename.up, checksum = new string('0', 64) });
        await store.Fails("Checksum mismatch for migration 'rename'.", "--migrate", "list");
        store.Manifest(rename);
        await store.Ok("--migrate", "up", "--migration-target", "latest");
        Assert.StartsWith("down\trename\t", await store.Ok("--migrate", "plan", "--migration-target", "base"));
        File.Delete(store.Journal);
        await store.Fails("The managed store is missing its transitions journal.", "--after");
        Assert.False(File.Exists(store.Journal));
    }

    [Fact]
    public async Task VersionedRollbackProtectsLinksCreatedAfterAMigration()
    {
        using var store = new Store();
        await store.Seed();
        await store.Ok("--vc", "--tag", "before");
        store.Manifest(new { id = "backfill", up = Backfill });
        await store.Ok("--migrate", "up");
        await store.Ok("(() ((later: backfill backfill)))");
        await store.Fails("Rollback would remove a link still referenced", "--migrate", "down");
        Assert.StartsWith("applied\tbackfill\t", await store.Ok("--migrate", "list"));
        Assert.Contains("(later: backfill backfill)", await store.Ok("--after"));

        await store.Ok("(((later: backfill backfill)) ())");
        await store.Ok("--migrate", "down");
        Assert.Contains("before", await store.Ok("--list-tags", "--migration-target", "base"));
        Assert.DoesNotContain("(backfill:", await store.Ok("--migration-target", "base", "--after"));
    }

    [Fact]
    public void ReaderUpgradesToAnExclusiveLockWhenMigrationsAppear()
    {
        using var store = new Store();
        var command = new RootCommand();
        var locks = new CliStoreLocks();
        locks.AddTo(command);
        var parsed = command.Parse(["--lock-timeout", "0"]);
        var recoveryChecked = false;
        using var held = locks.Acquire(parsed, [store.Db], readOnly: true, trace: false, out var exitCode, () =>
        {
            Assert.Contains("shared readers", StoreLock.Status([store.Db]));
            recoveryChecked = true;
            return true;
        });
        Assert.True(recoveryChecked);
        Assert.Null(exitCode);
        Assert.NotNull(held);
        Assert.Throws<StoreLockedException>(() => StoreLock.Acquire([store.Db], LockMode.Shared, new StoreLockOptions { TimeoutMs = 0 }));
    }
}
