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
        private string Db => Path.Combine(_directory.FullName, "state.links");
        internal string Journal => Path.Combine(_directory.FullName, "state.transitions.log");

        internal async Task Seed()
        {
            var input = Path.Combine(_directory.FullName, "bootstrap.lino");
            await File.WriteAllTextAsync(input, "(key: key key)\n(value: value value)\n(task: key value)\n");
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
}
