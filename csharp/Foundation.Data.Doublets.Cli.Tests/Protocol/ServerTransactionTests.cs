using Foundation.Data.Doublets.Cli.Protocol;
using Link.Foundation.Links.Notation.Binary;

namespace Foundation.Data.Doublets.Cli.Tests.Protocol;

public sealed class ServerTransactionTests
{
    private const string Query = "(() ((probe-one: probe-one probe-one) (probe-two: probe-two probe-two)))";

    private sealed class Store(string path) : NamedTypesDecorator<uint>(path)
    {
        public bool FailSecondName { get; set; }

        public override uint SetName(uint link, string name)
        {
            var result = base.SetName(link, name);
            if (FailSecondName && name == "probe-two")
            {
                FailSecondName = false;
                throw new IOException("injected second name failure");
            }
            return result;
        }
    }

    [Theory]
    [InlineData(false, false)]
    [InlineData(true, false)]
    [InlineData(false, true)]
    [InlineData(true, true)]
    public void CompoundRequestCommitsOrRollsBackBeforeReply(bool binary, bool fail)
    {
        var directory = Directory.CreateTempSubdirectory();
        try
        {
            using var data = new Store(Path.Combine(directory.FullName, "data"));
            using var journal = FileTransitionLog.Open(Path.Combine(directory.FullName, "journal"));
            journal.SyncOnAppend = false;
            using var transactions = new TransactionsDecorator(data, journal, RowUndoPolicy.WriteAheadImage);
            using var server = new RunningServer(transactions);
            using var client = server.Client(binary ? new BinaryLinoProtocol() : new TextLinoProtocol());
            if (fail)
            {
                client.QueryText("() ((existing: existing existing))");
                var before = client.QueryText("");
                using var subscriber = server.Client(new TextLinoProtocol());
                subscriber.QueryText("(subscribe: (* * *))");
                var names = data.CaptureNames().ToDictionary();
                data.FailSecondName = true;
                var error = Assert.Throws<LinoProtocolException>(() => client.QueryText(Query));
                Assert.Equal(LinoProtocolErrorKind.Remote, error.Kind);
                Assert.Contains("injected second name failure", error.Detail);
                Assert.Equal(before, subscriber.QueryText(""));
                Assert.Equal(0, subscriber.PendingNotifications);
                Assert.Equal(names, data.CaptureNames().ToDictionary());
            }

            var start = transactions.Log.Count;
            Assert.Contains("probe-two", client.QueryText(Query));
            var rows = transactions.Log.Skip(start).ToList();
            Assert.Equal(6, rows.Count);
            var id = Assert.Single(rows.Select(row => row.TransactionId).Distinct());
            var entries = journal.ReadLogEntries();
            Assert.Contains(TransactionsDecorator.CommitMarkerPrefix + id.ToString("N"), entries);
            var listing = client.QueryText("");
            Assert.Contains("probe-one", listing);
            Assert.Contains("probe-two", listing);
            Assert.Equal(entries, journal.ReadLogEntries());
        }
        finally
        {
            directory.Delete(recursive: true);
        }
    }
}
