using System.Buffers.Binary;
using System.Text;

namespace Foundation.Data.Doublets.Cli.Tests;

/// <summary>
/// The text database of the Rust and JavaScript CLIs opens here as the binary file they
/// build from it (<see cref="TextLinksFile{TLinkAddress}"/>). The expected words are the
/// bytes of <c>unitedBytes</c> in <c>js/server/src/united-links-file.js</c>, which
/// <c>rust/src/united_links_file.rs</c> writes too; <c>examples/binary-compat/matrix.mjs</c>
/// runs the three CLIs on one database in every direction.
/// </summary>
public sealed class TextLinksFileTests : IDisposable
{
    private readonly string _directory = Directory.CreateTempSubdirectory("text-links-file-").FullName;

    public void Dispose() => Directory.Delete(_directory, recursive: true);

    private string Db => Path.Combine(_directory, "db.links");

    private static byte[] Bytes(params uint[][] items)
    {
        var bytes = new byte[items.Length * 32];
        for (var item = 0; item < items.Length; item++)
            for (var field = 0; field < 8; field++)
                BinaryPrimitives.WriteUInt32LittleEndian(bytes.AsSpan(item * 32 + field * 4), items[item][field]);
        return bytes;
    }

    private static byte[] Build(string text, bool externalReferences = false) =>
        TextLinksFile<uint>.ToUnited(text.Split('\n'), "db.links", externalReferences);

    [Fact]
    public void BuildsTheFileTheOtherClisWrite()
    {
        // 6 is a hole the unused line does not record; it is freed before 2 and 5.
        var expected = Bytes(
            [7, 1048575, 3, 5, 3, 3, 6, 0],
            [1, 1, 0, 7, 2, 0, 7, 2],
            [5, 6, 0, 0, 0, 0, 0, 0],
            [1, 4, 1, 4, 4, 1, 4, 4],
            [4, 4, 0, 0, 1, 0, 0, 1],
            [6, 2, 0, 0, 0, 0, 0, 0],
            [2, 5, 0, 0, 0, 0, 0, 0],
            [1, 3, 0, 0, 1, 0, 0, 1]);
        Assert.Equal(expected, Build("# unused: 5 2\n(1 1 1)\n(3 1 4)\n(4 4 4)\n(7 1 3)\n"));
    }

    [Fact]
    public void BuildsANamesFileWithExternalReferences()
    {
        var expected = Bytes(
            [2, 1048575, 0, 0, 1, 1, 0, 0],
            [1, 1, 0, 2, 2, 0, 2, 2],
            [1, 4294967212, 0, 0, 1, 0, 0, 1]);
        Assert.Equal(expected, Build("(1 1 1)\n(2 1 4294967212)\n", externalReferences: true));
    }

    [Fact]
    public void RecoversTheFreeListOfAFileThatDoesNotRecordIt()
    {
        // Without the unused line the lowest missing address is handed out first; an unused
        // line drops 0, addresses past the end, stored links and repeats.
        var recovered = Build("(4 4 4)\n");
        Assert.Equal(recovered, Build("# unused: 0 9 4 1 1 2 3\n(4 4 4)\n"));
        Assert.Equal(1u, BinaryPrimitives.ReadUInt32LittleEndian(recovered.AsSpan(12)));
        Assert.Equal(Bytes([0, 1048575, 0, 0, 0, 0, 0, 0]), Build("# a comment\nnot a link\n"));
    }

    [Theory]
    [InlineData("(1 1 1 \"one\")\n")]
    [InlineData("(1 1 1)\n# link-cli:name:1 1 ~1{6f6e65}\n")]
    public void RefusesATextDatabaseWithNames(string text)
    {
        var error = Assert.Throws<InvalidDataException>(() => Build(text));
        Assert.Contains("holds names", error.Message, StringComparison.Ordinal);
    }

    [Fact]
    public void TellsTextFromABinaryStore()
    {
        Assert.False(TextLinksFile<uint>.IsText(Db));
        File.WriteAllBytes(Db, []);
        Assert.False(TextLinksFile<uint>.IsText(Db));
        File.WriteAllText(Db, "(1 1 1)\n");
        Assert.True(TextLinksFile<uint>.IsText(Db));
        File.WriteAllBytes(Db, Build("(1 1 1)\n"));
        Assert.False(TextLinksFile<uint>.IsText(Db));
    }

    /// <summary>Rewrites a binary store as the text rows the Rust and JavaScript CLIs write.</summary>
    private static void WriteAsText(string path)
    {
        var bytes = File.ReadAllBytes(path);
        uint Word(uint item, int field) => BinaryPrimitives.ReadUInt32LittleEndian(bytes.AsSpan((int)item * 32 + field * 4));
        var freed = new List<uint>();
        for (uint current = Word(0, 3), step = 0; step < Word(0, 2); step++, current = Word(current, 1))
            freed.Add(current);
        var text = new StringBuilder();
        if (freed.Count > 0) text.Append("# unused: ").AppendJoin(' ', freed).Append('\n');
        for (uint index = 1; index <= Word(0, 0); index++)
            if (!freed.Contains(index)) text.Append($"({index} {Word(index, 0)} {Word(index, 1)})\n");
        File.WriteAllText(path, text.ToString());
    }

    [Fact]
    public async Task OpensATextDatabaseAndKeepsItBinaryAfterAWrite()
    {
        Clink.AssertSucceeded(await Clink.RunAsync("--db", Db, "() ((1 1) (2 2) (3 3) (type: type type))"));
        Clink.AssertSucceeded(await Clink.RunAsync("--db", Db, "((3 3)) ()"));
        var names = NamedTypesDecorator<uint>.MakeNamesDatabaseFilename(Db);
        var view = await Clink.RunAsync("--db", Db, "--after", "");
        WriteAsText(Db);
        WriteAsText(names);
        Assert.True(TextLinksFile<uint>.IsText(Db));

        // A read opens the text without changing it.
        Assert.Equal(view.Stdout, (await Clink.RunAsync("--db", Db, "--after", "")).Stdout);
        Assert.True(TextLinksFile<uint>.IsText(Db));

        // A write takes the freed address 3 and leaves both files binary.
        Clink.AssertSucceeded(await Clink.RunAsync("--db", Db, "() ((child: 1 2))"));
        Assert.False(TextLinksFile<uint>.IsText(Db));
        Assert.False(TextLinksFile<uint>.IsText(names));
        var after = await Clink.RunAsync("--db", Db, "--after", "");
        Assert.Equal("(1: 1 1)\n(2: 2 2)\n(child: 1 2)\n(type: type type)\n", after.Stdout);
    }
}
