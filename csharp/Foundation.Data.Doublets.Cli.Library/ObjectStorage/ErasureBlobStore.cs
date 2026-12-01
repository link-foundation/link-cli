namespace Foundation.Data.Doublets.Cli.ObjectStorage;

/// <summary>
/// A blob store that cuts every blob into K data and M parity shards (<see cref="ReedSolomon"/>) kept in K+M child
/// stores, so any M of them can be lost (<c>--s3-erasure K+M</c>, features specification, section 5). A child that
/// fails (a lost disk, an unreachable endpoint) counts as a missing shard.
/// </summary>
public sealed class ErasureBlobStore : IBlobStore
{
    private readonly IReadOnlyList<IBlobStore> _children;
    private long? _scrubbed;

    /// <summary>K data and M parity shards in <paramref name="children"/> (exactly K+M of them).</summary>
    public ErasureBlobStore(int k, int m, IReadOnlyList<IBlobStore> children)
    {
        ArgumentNullException.ThrowIfNull(children);
        Check(k, m, children.Count);
        (K, M, _children) = (k, m, children);
    }

    public int K { get; }

    public int M { get; }

    /// <summary>The child stores, in shard order.</summary>
    public IReadOnlyList<IBlobStore> Children => _children;

    /// <summary>How often, in milliseconds, <see cref="Maintain"/> reads every blob and heals it.</summary>
    public long ScrubEvery { get; init; } = 3_600_000;

    /// <summary>The clock of the scrub interval.</summary>
    public Func<long> Clock { get; init; } = ObjectStoreRules.NowMillis;

    /// <summary>Checks K, M and the number of shard stores.</summary>
    public static void Check(int k, int m, int shards)
    {
        if (k < 1 || m < 0 || k + m > 255)
        {
            throw new ArgumentException("--s3-erasure K+M needs 1 <= K and K+M <= 255.");
        }
        if (shards != k + m)
        {
            throw new ArgumentException($"--s3-erasure {k}+{m} needs {k + m} --s3-shard, not {shards}.");
        }
    }

    /// <summary>Reads <c>K+M</c>: the numbers of data and parity shards.</summary>
    public static (int K, int M) ParseSpec(string text)
    {
        ArgumentNullException.ThrowIfNull(text);
        var parts = text.Trim().Split('+');
        if (parts.Length == 2
            && int.TryParse(parts[0], System.Globalization.NumberStyles.None, System.Globalization.CultureInfo.InvariantCulture, out var k)
            && int.TryParse(parts[1], System.Globalization.NumberStyles.None, System.Globalization.CultureInfo.InvariantCulture, out var m))
        {
            return (k, m);
        }
        throw new ArgumentException($"Invalid --s3-erasure value '{text}'. Use K+M, e.g. 4+2.");
    }

    private int Quorum => K == M ? K + 1 : K;

    private static string ShardId(string id, int index) => $"{id}.{index}";

    private static void Warn(string message) => DiagnosticOutput.WriteErrorLine($"clink s3: erasure: {message}");

    /// <summary>Shard <paramref name="index"/> of blob <paramref name="id"/>, null when it is missing or damaged.</summary>
    private (byte[] Shard, long Length)? ReadShard(string id, int index)
    {
        try
        {
            return ReedSolomon.Unframe(_children[index].Get(ShardId(id, index), null), K, M, index);
        }
        catch (Exception)
        {
            return null;
        }
    }

    /// <summary>The whole blob; rewrites the shards found lost or damaged (all of them when <paramref name="scrub"/>).</summary>
    private byte[] Read(string id, bool scrub)
    {
        BlobIds.Check(id);
        var good = new List<(int Index, byte[] Shard)>();
        var bad = new List<int>();
        long? length = null;
        void Take(int index, (byte[] Shard, long Length)? shard)
        {
            if (shard is var (bytes, size) && (length is null || length == size))
            {
                length = size;
                good.Add((index, bytes));
            }
            else
            {
                bad.Add(index);
            }
        }
        for (var index = 0; index < K; index++)
        {
            Take(index, ReadShard(id, index));
        }
        var next = K;
        for (; good.Count < K && next < K + M; next++)
        {
            Take(next, ReadShard(id, next));
        }
        if (good.Count < K || length is not { } total)
        {
            throw new IOException($"only {good.Count} of {K} shards are readable");
        }
        var data = ReedSolomon.Decode(good, K, M, total);
        if (Digest.Sha256Hex(data) != id[..64])
        {
            throw new IOException($"blob {id} does not match its address");
        }
        if (scrub)
        {
            // The parity shards past the ones read were not checked: check them now.
            for (var index = next; index < K + M; index++)
            {
                if (ReadShard(id, index) is null)
                {
                    bad.Add(index);
                }
            }
        }
        if (bad.Count > 0)
        {
            var shards = ReedSolomon.Encode(data, K, M);
            foreach (var index in bad)
            {
                try
                {
                    _children[index].PutAt(ShardId(id, index), ReedSolomon.Frame(shards[index], K, M, index, total));
                    Warn($"rewrote shard {index} of blob {id}");
                }
                catch (Exception error)
                {
                    Warn($"cannot heal shard {index} of blob {id}: {error.Message}");
                }
            }
        }
        return data;
    }

    public string Put(ReadOnlySpan<byte> data)
    {
        var id = Digest.Sha256Hex(data);
        PutAt(id, data);
        return id;
    }

    /// <summary>Stores <paramref name="data"/> as the shards of <paramref name="id"/>; needs a quorum of child stores.</summary>
    public void PutAt(string id, ReadOnlySpan<byte> data)
    {
        BlobIds.Check(id);
        var shards = ReedSolomon.Encode(data, K, M);
        var written = new List<int>();
        Exception? failure = null;
        for (var index = 0; index < shards.Length; index++)
        {
            try
            {
                _children[index].PutAt(ShardId(id, index), ReedSolomon.Frame(shards[index], K, M, index, data.Length));
                written.Add(index);
            }
            catch (Exception error)
            {
                failure = error;
            }
        }
        if (written.Count < Quorum)
        {
            foreach (var index in written)
            {
                TryDelete(index, ShardId(id, index));
            }
            throw new IOException(
                $"only {written.Count} of {K + M} shards were stored (at least {Quorum} are needed): "
                + (failure?.Message ?? "no shard store"),
                failure);
        }
        if (failure is not null)
        {
            Warn($"blob {id} is missing a shard until the scrub: {failure.Message}");
        }
    }

    private void TryDelete(int index, string shardId)
    {
        try
        {
            _children[index].Delete(shardId);
        }
        catch (Exception)
        {
            // An unreachable store keeps an orphan shard; nothing reads it.
        }
    }

    public byte[] Get(string id, (long Start, long End)? range) => MemoryBlobStore.Slice(Read(id, false), range);

    public bool Contains(string id)
    {
        if (!BlobIds.IsValid(id))
        {
            return false;
        }
        var found = 0;
        for (var index = 0; index < K + M; index++)
        {
            try
            {
                if (_children[index].Contains(ShardId(id, index)) && ++found >= K)
                {
                    return true;
                }
            }
            catch (Exception)
            {
                // A store that fails holds no shard.
            }
        }
        return false;
    }

    /// <summary>
    /// Removes all K+M shards. A store that fails keeps an orphan shard, which the garbage collection of the next
    /// start removes; the delete itself succeeds.
    /// </summary>
    public void Delete(string id)
    {
        BlobIds.Check(id);
        for (var index = 0; index < K + M; index++)
        {
            try
            {
                _children[index].Delete(ShardId(id, index));
            }
            catch (Exception error)
            {
                Warn($"cannot delete shard {index} of blob {id}: {error.Message}");
            }
        }
    }

    /// <summary>The distinct blob ids of the shards the reachable stores list.</summary>
    public IReadOnlyList<string> List()
    {
        var ids = new SortedSet<string>(StringComparer.Ordinal);
        var listed = 0;
        Exception? failure = null;
        foreach (var child in _children)
        {
            try
            {
                foreach (var name in child.List())
                {
                    var dot = name.IndexOf('.', StringComparison.Ordinal);
                    if (dot == 64 && BlobIds.IsValid(name))
                    {
                        ids.Add(name[..64]);
                    }
                }
                listed++;
            }
            catch (Exception error)
            {
                failure = error;
            }
        }
        if (listed == 0 && failure is not null)
        {
            throw new IOException($"no shard store can be listed: {failure.Message}", failure);
        }
        return [.. ids];
    }

    /// <summary>The child stores' maintenance, then a scrub when one is due.</summary>
    public void Maintain()
    {
        foreach (var child in _children)
        {
            try
            {
                child.Maintain();
            }
            catch (Exception error)
            {
                Warn($"a shard store failed its maintenance: {error.Message}");
            }
        }
        var now = Clock();
        _scrubbed ??= now;
        if (now - _scrubbed < ScrubEvery)
        {
            return;
        }
        _scrubbed = now;
        Scrub();
    }

    /// <summary>Reads every blob and rewrites its lost or damaged shards now.</summary>
    public void Scrub()
    {
        foreach (var id in List())
        {
            try
            {
                Read(id, true);
            }
            catch (Exception error)
            {
                Warn($"scrub cannot read blob {id}: {error.Message}");
            }
        }
    }
}
