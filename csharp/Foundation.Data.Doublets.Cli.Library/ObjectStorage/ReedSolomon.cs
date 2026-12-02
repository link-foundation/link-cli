using System.Buffers.Binary;

namespace Foundation.Data.Doublets.Cli.ObjectStorage;

/// <summary>
/// Systematic Reed-Solomon over GF(2^8) (polynomial <c>0x11d</c>, generator 2) with a Cauchy parity matrix, and the
/// shard frame, as the Rust and JavaScript <c>clink</c> (features specification, section 5).
/// </summary>
public static class ReedSolomon
{
    /// <summary>The frame header: magic, version, K, M, index, length, SHA-256.</summary>
    public const int Header = 48;

    private const byte Version = 1;

    private static readonly byte[] Magic = "clec"u8.ToArray();

    private static readonly byte[] Exp = new byte[512];

    private static readonly byte[] Log = new byte[256];

#pragma warning disable CA1810 // The tables are computed once, in order.
    static ReedSolomon()
    {
        var x = 1;
        for (var i = 0; i < 255; i++)
        {
            Exp[i] = (byte)x;
            Log[x] = (byte)i;
            x <<= 1;
            if ((x & 0x100) != 0)
            {
                x ^= 0x11d;
            }
        }
        for (var i = 255; i < 512; i++)
        {
            Exp[i] = Exp[i - 255];
        }
    }
#pragma warning restore CA1810

    /// <summary>Multiplication in GF(2^8).</summary>
    public static byte Mul(byte a, byte b) => a == 0 || b == 0 ? (byte)0 : Exp[Log[a] + Log[b]];

    /// <summary>The multiplicative inverse of a non-zero element.</summary>
    public static byte Inv(byte a) => Exp[255 - Log[a]];

    /// <summary>The parity rows: <c>C[i][j] = 1 / ((K + i) XOR j)</c>.</summary>
    public static byte[][] Cauchy(int k, int m)
    {
        var rows = new byte[m][];
        for (var i = 0; i < m; i++)
        {
            rows[i] = new byte[k];
            for (var j = 0; j < k; j++)
            {
                rows[i][j] = Inv((byte)((k + i) ^ j));
            }
        }
        return rows;
    }

    /// <summary>Cuts <paramref name="data"/> into K zero-padded data shards and computes M parity shards.</summary>
    public static byte[][] Encode(ReadOnlySpan<byte> data, int k, int m)
    {
        var size = (data.Length + k - 1) / k;
        var shards = new byte[k + m][];
        for (var j = 0; j < k; j++)
        {
            shards[j] = new byte[size];
            var start = Math.Min(j * size, data.Length);
            var end = Math.Min((j + 1) * size, data.Length);
            data[start..end].CopyTo(shards[j]);
        }
        var parity = Cauchy(k, m);
        for (var i = 0; i < m; i++)
        {
            var output = new byte[size];
            for (var j = 0; j < k; j++)
            {
                MultiplyAdd(output, parity[i][j], shards[j]);
            }
            shards[k + i] = output;
        }
        return shards;
    }

    private static void MultiplyAdd(byte[] output, byte coefficient, byte[] shard)
    {
        if (coefficient == 0)
        {
            return;
        }
        var log = Log[coefficient];
        for (var at = 0; at < output.Length && at < shard.Length; at++)
        {
            if (shard[at] != 0)
            {
                output[at] ^= Exp[log + Log[shard[at]]];
            }
        }
    }

    /// <summary>Inverts a K×K matrix (Gauss-Jordan); null when it is singular.</summary>
    private static byte[][]? Invert(byte[][] rows)
    {
        var k = rows.Length;
        var a = new byte[k][];
        for (var i = 0; i < k; i++)
        {
            a[i] = new byte[2 * k];
            rows[i].CopyTo(a[i], 0);
            a[i][k + i] = 1;
        }
        for (var column = 0; column < k; column++)
        {
            var pivot = column;
            while (pivot < k && a[pivot][column] == 0)
            {
                pivot++;
            }
            if (pivot == k)
            {
                return null;
            }
            (a[column], a[pivot]) = (a[pivot], a[column]);
            var factor = Inv(a[column][column]);
            for (var at = 0; at < 2 * k; at++)
            {
                a[column][at] = Mul(factor, a[column][at]);
            }
            for (var row = 0; row < k; row++)
            {
                if (row != column && a[row][column] is var scale and not 0)
                {
                    for (var at = 0; at < 2 * k; at++)
                    {
                        a[row][at] ^= Mul(scale, a[column][at]);
                    }
                }
            }
        }
        return [.. a.Select(row => row[k..])];
    }

    /// <summary>Rebuilds <paramref name="length"/> bytes from any K shards (index, bytes).</summary>
    /// <exception cref="IOException">Fewer than K distinct shards, or shards that do not decode.</exception>
    public static byte[] Decode(IEnumerable<(int Index, byte[] Shard)> available, int k, int m, long length)
    {
        ArgumentNullException.ThrowIfNull(available);
        var chosen = available.GroupBy(pair => pair.Index).Select(group => group.First()).OrderBy(pair => pair.Index).Take(k).ToList();
        if (chosen.Count < k)
        {
            throw new IOException($"only {chosen.Count} of {k} shards are readable");
        }
        var parity = Cauchy(k, m);
        var rows = chosen.Select(pair =>
        {
            if (pair.Index >= k)
            {
                return parity[pair.Index - k];
            }
            var row = new byte[k];
            row[pair.Index] = 1;
            return row;
        }).ToArray();
        var inverse = Invert(rows) ?? throw new IOException("the shards do not decode");
        var size = chosen[0].Shard.Length;
        var data = new byte[(long)size * k];
        var piece = new byte[size];
        for (var row = 0; row < k; row++)
        {
            Array.Clear(piece);
            for (var at = 0; at < k; at++)
            {
                MultiplyAdd(piece, inverse[row][at], chosen[at].Shard);
            }
            piece.CopyTo(data, row * size);
        }
        return data.AsSpan(0, (int)Math.Min(length, data.Length)).ToArray();
    }

    /// <summary>The stored shard: the 48-byte header, then the bytes.</summary>
    public static byte[] Frame(ReadOnlySpan<byte> shard, int k, int m, int index, long length)
    {
        var framed = new byte[Header + shard.Length];
        Magic.CopyTo(framed, 0);
        framed[4] = Version;
        framed[5] = (byte)k;
        framed[6] = (byte)m;
        framed[7] = (byte)index;
        BinaryPrimitives.WriteUInt64BigEndian(framed.AsSpan(8), (ulong)length);
        Digest.Sha256(shard).CopyTo(framed, 16);
        shard.CopyTo(framed.AsSpan(Header));
        return framed;
    }

    /// <summary>The shard and the blob length of a frame whose header matches and whose checksum holds, or null.</summary>
    public static (byte[] Shard, long Length)? Unframe(ReadOnlySpan<byte> framed, int k, int m, int index)
    {
        if (framed.Length < Header
            || !framed[..4].SequenceEqual(Magic)
            || framed[4] != Version
            || framed[5] != (byte)k
            || framed[6] != (byte)m
            || framed[7] != (byte)index)
        {
            return null;
        }
        var length = BinaryPrimitives.ReadUInt64BigEndian(framed[8..16]);
        var shard = framed[Header..];
        if (length > long.MaxValue || (ulong)shard.Length != (length + (ulong)k - 1) / (ulong)k
            || !Digest.Sha256(shard).AsSpan().SequenceEqual(framed[16..48]))
        {
            return null;
        }
        return (shard.ToArray(), (long)length);
    }
}
