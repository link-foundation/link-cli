using System.Buffers.Binary;
using System.Security.Cryptography;

namespace Foundation.Data.Doublets.Cli.ObjectStorage;

/// <summary>
/// The digests the S3 wire needs: MD5 for ETags and <c>Content-MD5</c>, SHA-256 and HMAC-SHA256 for Signature
/// Version 4 and content addresses, and the CRC checksums (<c>x-amz-checksum-*</c>) recent AWS SDKs send.
/// </summary>
public static class Digest
{
    private static readonly uint[] Crc32Table = Table32(0xEDB8_8320);
    private static readonly uint[] Crc32CTable = Table32(0x82F6_3B78);
    private static readonly ulong[] Crc64NvmeTable = Table64(0x9A6C_9329_AC4B_C9B5);

    /// <summary>Lowercase hexadecimal of <paramref name="bytes"/>.</summary>
    public static string Hex(ReadOnlySpan<byte> bytes) => Convert.ToHexStringLower(bytes);

    public static byte[] Sha256(ReadOnlySpan<byte> bytes) => SHA256.HashData(bytes);

    public static string Sha256Hex(ReadOnlySpan<byte> bytes) => Hex(SHA256.HashData(bytes));

    public static byte[] HmacSha256(ReadOnlySpan<byte> key, ReadOnlySpan<byte> message) =>
        HMACSHA256.HashData(key, message);

    public static byte[] Md5(ReadOnlySpan<byte> bytes) => MD5.HashData(bytes);

    public static string Md5Hex(ReadOnlySpan<byte> bytes) => Hex(MD5.HashData(bytes));

    /// <summary>CRC-32 (ISO-HDLC), the <c>x-amz-checksum-crc32</c> algorithm.</summary>
    public static uint Crc32(ReadOnlySpan<byte> bytes) => Reflected32(bytes, Crc32Table);

    /// <summary>CRC-32C (Castagnoli), the <c>x-amz-checksum-crc32c</c> algorithm.</summary>
    public static uint Crc32C(ReadOnlySpan<byte> bytes) => Reflected32(bytes, Crc32CTable);

    /// <summary>CRC-64/NVME, the <c>x-amz-checksum-crc64nvme</c> algorithm.</summary>
    public static ulong Crc64Nvme(ReadOnlySpan<byte> bytes)
    {
        var crc = ulong.MaxValue;
        foreach (var value in bytes)
        {
            crc = Crc64NvmeTable[(byte)(crc ^ value)] ^ (crc >> 8);
        }
        return ~crc;
    }

    /// <summary>Standard padded base64 of <paramref name="bytes"/>.</summary>
    public static string Base64(ReadOnlySpan<byte> bytes) => Convert.ToBase64String(bytes);

    /// <summary>Decodes standard base64, padded or not; null when it is not base64.</summary>
    public static byte[]? Base64Decode(string text)
    {
        ArgumentNullException.ThrowIfNull(text);
        var trimmed = text.TrimEnd('=');
        var padded = trimmed + new string('=', (4 - (trimmed.Length % 4)) % 4);
        if (trimmed.Length % 4 == 1)
        {
            return null;
        }
        try
        {
            return Convert.FromBase64String(padded);
        }
        catch (FormatException)
        {
            return null;
        }
    }

    /// <summary>
    /// The value an <c>x-amz-checksum-&lt;algorithm&gt;</c> header carries for <paramref name="bytes"/>, or null for an
    /// algorithm this server does not compute.
    /// </summary>
    public static string? Checksum(string algorithm, ReadOnlySpan<byte> bytes)
    {
        ArgumentNullException.ThrowIfNull(algorithm);
        Span<byte> buffer = stackalloc byte[8];
        switch (algorithm.ToLowerInvariant())
        {
            case "crc32":
                BinaryPrimitives.WriteUInt32BigEndian(buffer, Crc32(bytes));
                return Base64(buffer[..4]);
            case "crc32c":
                BinaryPrimitives.WriteUInt32BigEndian(buffer, Crc32C(bytes));
                return Base64(buffer[..4]);
            case "crc64nvme":
                BinaryPrimitives.WriteUInt64BigEndian(buffer, Crc64Nvme(bytes));
                return Base64(buffer);
            case "sha1":
                return Base64(SHA1.HashData(bytes));
            case "sha256":
                return Base64(SHA256.HashData(bytes));
            default:
                return null;
        }
    }

    private static uint Reflected32(ReadOnlySpan<byte> bytes, uint[] table)
    {
        var crc = uint.MaxValue;
        foreach (var value in bytes)
        {
            crc = table[(byte)(crc ^ value)] ^ (crc >> 8);
        }
        return ~crc;
    }

    private static uint[] Table32(uint polynomial)
    {
        var table = new uint[256];
        for (uint at = 0; at < 256; at++)
        {
            var crc = at;
            for (var bit = 0; bit < 8; bit++)
            {
                crc = (crc & 1) == 1 ? (crc >> 1) ^ polynomial : crc >> 1;
            }
            table[at] = crc;
        }
        return table;
    }

    private static ulong[] Table64(ulong polynomial)
    {
        var table = new ulong[256];
        for (ulong at = 0; at < 256; at++)
        {
            var crc = at;
            for (var bit = 0; bit < 8; bit++)
            {
                crc = (crc & 1) == 1 ? (crc >> 1) ^ polynomial : crc >> 1;
            }
            table[at] = crc;
        }
        return table;
    }
}
