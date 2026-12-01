namespace Foundation.Data.Doublets.Cli.ObjectStorage;

/// <summary>
/// Where the bytes of objects live: content-addressed, named by their SHA-256, so equal content is stored once and a
/// write is idempotent.
/// </summary>
public interface IBlobStore
{
    /// <summary>Stores <paramref name="data"/> and returns its address, the hex SHA-256.</summary>
    string Put(ReadOnlySpan<byte> data);

    /// <summary>The bytes start..end of a blob, or all of it.</summary>
    byte[] Get(string id, (long Start, long End)? range);

    bool Contains(string id);

    /// <summary>Deleting an absent blob succeeds.</summary>
    void Delete(string id);

    /// <summary>Every stored address, for garbage collection.</summary>
    IReadOnlyList<string> List();
}

/// <summary>Blobs in RAM: for tests, caches and nodes whose disk is a RAM disk.</summary>
public sealed class MemoryBlobStore : IBlobStore
{
    private readonly SortedDictionary<string, byte[]> _blobs = new(StringComparer.Ordinal);

    public string Put(ReadOnlySpan<byte> data)
    {
        var id = Digest.Sha256Hex(data);
        if (!_blobs.ContainsKey(id))
        {
            _blobs[id] = data.ToArray();
        }
        return id;
    }

    public byte[] Get(string id, (long Start, long End)? range) =>
        _blobs.TryGetValue(id, out var data)
            ? Slice(data, range)
            : throw new InvalidOperationException($"blob {id} is missing");

    public bool Contains(string id) => _blobs.ContainsKey(id);

    public void Delete(string id) => _blobs.Remove(id);

    public IReadOnlyList<string> List() => [.. _blobs.Keys];

    internal static byte[] Slice(byte[] data, (long Start, long End)? range)
    {
        if (range is not var (start, end))
        {
            return (byte[])data.Clone();
        }
        end = Math.Min(end, data.Length);
        start = Math.Min(start, end);
        return data.AsSpan((int)start, (int)(end - start)).ToArray();
    }
}

/// <summary>
/// Blobs as files of a directory, <c>&lt;dir&gt;/&lt;first two hex digits&gt;/&lt;sha256&gt;</c>, each written to a
/// temporary file, synced and renamed into place, so a crash leaves a whole blob or none.
/// </summary>
public sealed class DirectoryBlobStore : IBlobStore
{
    private DirectoryBlobStore(string root, bool sync)
    {
        Root = root;
        Sync = sync;
    }

    public string Root { get; }

    /// <summary>
    /// Whether every blob is synced to the device before it counts as written (on by default; off for RAM disks and
    /// throwaway stores).
    /// </summary>
    public bool Sync { get; }

    /// <summary>Opens (creating) the directory <paramref name="root"/>.</summary>
    public static DirectoryBlobStore Open(string root, bool sync = true)
    {
        ArgumentNullException.ThrowIfNull(root);
        try
        {
            Directory.CreateDirectory(Path.Combine(root, "tmp"));
        }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException)
        {
            throw new IOException($"cannot create {root}: {error.Message}", error);
        }
        return new DirectoryBlobStore(root, sync);
    }

    private string PathOf(string id) => Path.Combine(Root, id[..2], id);

    private static bool IsValidId(string id) => id.Length == 64 && id.All(char.IsAsciiHexDigit);

    private static void CheckId(string id)
    {
        if (!IsValidId(id))
        {
            throw new InvalidOperationException($"\"{id}\" is not a blob address");
        }
    }

    public string Put(ReadOnlySpan<byte> data)
    {
        var id = Digest.Sha256Hex(data);
        var path = PathOf(id);
        if (File.Exists(path))
        {
            return id;
        }
        var temporary = Path.Combine(Root, "tmp", $"{id}.{ObjectStoreRules.NewId()}");
        using (var file = new FileStream(temporary, FileMode.CreateNew, FileAccess.Write))
        {
            file.Write(data);
            if (Sync)
            {
                file.Flush(flushToDisk: true);
            }
        }
        Directory.CreateDirectory(Path.GetDirectoryName(path)!);
        File.Move(temporary, path, overwrite: true);
        return id;
    }

    public byte[] Get(string id, (long Start, long End)? range)
    {
        CheckId(id);
        FileStream file;
        try
        {
            file = new FileStream(PathOf(id), FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete);
        }
        catch (Exception error) when (error is FileNotFoundException or DirectoryNotFoundException)
        {
            throw new IOException($"blob {id} is missing", error);
        }
        using (file)
        {
            var length = file.Length;
            var (start, end) = range ?? (0, length);
            (start, end) = (Math.Min(start, length), Math.Min(end, length));
            var data = new byte[Math.Max(end, start) - start];
            file.Seek(start, SeekOrigin.Begin);
            file.ReadExactly(data);
            return data;
        }
    }

    public bool Contains(string id) => IsValidId(id) && File.Exists(PathOf(id));

    public void Delete(string id)
    {
        CheckId(id);
        try
        {
            File.Delete(PathOf(id));
        }
        catch (DirectoryNotFoundException)
        {
        }
    }

    public IReadOnlyList<string> List()
    {
        var ids = new List<string>();
        foreach (var shard in Directory.EnumerateDirectories(Root))
        {
            if (Path.GetFileName(shard) == "tmp")
            {
                continue;
            }
            ids.AddRange(Directory.EnumerateFiles(shard).Select(Path.GetFileName).OfType<string>().Where(IsValidId));
        }
        ids.Sort(StringComparer.Ordinal);
        return ids;
    }
}
