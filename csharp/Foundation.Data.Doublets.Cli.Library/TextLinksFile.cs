using System.Diagnostics.CodeAnalysis;
using System.Globalization;
using System.Numerics;
using System.Runtime.CompilerServices;
using System.Runtime.InteropServices;
using Platform.Data;
using Platform.Data.Doublets;
using Platform.Data.Doublets.Memory;
using Platform.Data.Doublets.Memory.United.Generic;
using Platform.Memory;

namespace Foundation.Data.Doublets.Cli;

/// <summary>
/// The text database of the Rust and JavaScript CLIs, so a <c>--db</c> they wrote opens here.
/// </summary>
/// <remarks>
/// Those CLIs keep their links as text rows, <c>(index source target)</c>, after a
/// <c># unused: a b c</c> line that lists the freed addresses most recently freed first.
/// <see cref="ToUnited"/> builds the <see cref="UnitedMemoryLinks{TLinkAddress}"/> file
/// holding the same links and the same free list, the way the other CLIs build it
/// (<c>rust/src/united_links_file.rs</c>, <c>js/server/src/united-links-file.js</c>):
/// every address up to the highest link created, the links set, then the addresses no
/// link occupies freed -- those the line does not record lowest first, then the line
/// from its end, so the address it lists first is handed out next. They read and keep
/// writing that file, so the database stays readable to all three after any of them
/// writes it. A text database that holds names is refused: the united file has no
/// place for them.
/// </remarks>
internal static class TextLinksFile<TLinkAddress>
    where TLinkAddress : struct,
        IUnsignedNumber<TLinkAddress>,
        IComparisonOperators<TLinkAddress, TLinkAddress, bool>,
        IShiftOperators<TLinkAddress, int, TLinkAddress>,
        IBitwiseOperators<TLinkAddress, TLinkAddress, TLinkAddress>,
        IMinMaxValue<TLinkAddress>
{
    private const string UnusedHeader = "# unused:";
    private const string NameHeader = "# link-cli:name:";

    /// <summary>
    /// Whether <paramref name="path"/> holds text rows: a united file starts with header
    /// words that are zero in every store below 2^24 links, and the text has no NUL byte.
    /// </summary>
    internal static bool IsText(string path)
    {
        if (!File.Exists(path)) return false;
        using var file = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.ReadWrite);
        Span<byte> head = stackalloc byte[64];
        var read = file.ReadAtLeast(head, head.Length, throwOnEndOfStream: false);
        return read > 0 && !head[..read].Contains((byte)0);
    }

    /// <summary>Replaces the text database at <paramref name="path"/> with its united file.</summary>
    internal static void ConvertInPlace(string path, bool externalReferences)
    {
        var saving = $"{path}.{Environment.ProcessId}.{Guid.NewGuid():N}.saving";
        try
        {
            File.WriteAllBytes(saving, ToUnited(File.ReadAllLines(path), path, externalReferences));
            File.Move(saving, path, overwrite: true);
        }
        finally { File.Delete(saving); }
    }

    /// <summary>A heap copy of the united file of the text database at <paramref name="path"/>.</summary>
    [SuppressMessage("Reliability", "CA2000:Dispose objects before losing scope",
        Justification = "The caller's store owns the returned memory.")]
    internal static HeapResizableDirectMemory OpenInMemory(string path, bool externalReferences)
    {
        var bytes = ToUnited(File.ReadAllLines(path), path, externalReferences);
        var memory = new HeapResizableDirectMemory(Math.Max(bytes.Length, 8));
        memory.UsedCapacity = bytes.Length;
        Marshal.Copy(bytes, 0, memory.Pointer, bytes.Length);
        return memory;
    }

    /// <summary>The united file of the text rows <paramref name="lines"/>.</summary>
    internal static byte[] ToUnited(IEnumerable<string> lines, string path, bool externalReferences)
    {
        var links = new SortedDictionary<uint, (uint Source, uint Target)>();
        List<uint>? recorded = null;
        foreach (var raw in lines)
        {
            var line = raw.Trim();
            if (line.StartsWith(UnusedHeader, StringComparison.Ordinal))
            {
                recorded = [];
                foreach (var word in Words(line[UnusedHeader.Length..]))
                    if (uint.TryParse(word, NumberStyles.None, CultureInfo.InvariantCulture, out var address))
                        recorded.Add(address);
                continue;
            }
            if (line.StartsWith(NameHeader, StringComparison.Ordinal)) throw NamesRefused(path);
            if (line.Length == 0 || line[0] == '#') continue;
            var fields = Words(line.Trim('(', ')'));
            if (fields.Length < 3
                || !uint.TryParse(fields[0], NumberStyles.None, CultureInfo.InvariantCulture, out var index)
                || !uint.TryParse(fields[1], NumberStyles.None, CultureInfo.InvariantCulture, out var source)
                || !uint.TryParse(fields[2], NumberStyles.None, CultureInfo.InvariantCulture, out var target))
                continue;
            if (fields.Length > 3) throw NamesRefused(path);
            links[index] = (source, target);
        }
        var allocated = links.Count == 0 ? 0u : links.Keys.Max();
        return Build(links, allocated, Unused(links, allocated, recorded), externalReferences);
    }

    /// <summary>
    /// The freed addresses, the one to hand out next last: the recorded line reversed, or
    /// the addresses missing below the highest link, lowest handed out first.
    /// </summary>
    private static List<uint> Unused(SortedDictionary<uint, (uint, uint)> links, uint allocated, List<uint>? recorded)
    {
        var seen = new HashSet<uint>();
        if (recorded is null)
        {
            var missing = new List<uint>();
            for (var address = allocated - 1; address > 0 && address < allocated; address--)
                if (!links.ContainsKey(address)) missing.Add(address);
            return missing;
        }
        recorded.Reverse();
        return recorded.Where(address => address > 0 && address < allocated
            && !links.ContainsKey(address) && seen.Add(address)).ToList();
    }

    [SuppressMessage("Reliability", "CA2000:Dispose objects before losing scope",
        Justification = "The store owns the memory and disposes it.")]
    private static byte[] Build(SortedDictionary<uint, (uint Source, uint Target)> links, uint allocated,
        List<uint> unused, bool externalReferences)
    {
        var itemSize = 8 * Unsafe.SizeOf<TLinkAddress>();
        var step = UnitedMemoryLinks<TLinkAddress>.DefaultLinksSizeStep;
        var memory = new HeapResizableDirectMemory(step);
        using var store = new UnitedMemoryLinks<TLinkAddress>(memory, step,
            new LinksConstants<TLinkAddress>(externalReferences), IndexTreeType.Default);
        for (var address = 0u; address < allocated; address++) store.Create();
        foreach (var (index, (source, target)) in links)
            if (source != 0 || target != 0)
                store.Update(Address(index), Address(source), Address(target));
        var occupied = new HashSet<uint>(links.Keys);
        occupied.UnionWith(unused);
        var freed = new List<uint>();
        for (var address = 1u; address <= allocated; address++)
            if (!occupied.Contains(address)) freed.Add(address);
        foreach (var address in freed.Concat(unused)) store.Delete(Address(address));
        var bytes = new byte[(allocated + 1L) * itemSize];
        Marshal.Copy(memory.Pointer, bytes, 0, bytes.Length);
        return bytes;
    }

    private static TLinkAddress Address(uint value) => TLinkAddress.CreateTruncating(value);

    private static string[] Words(string text) =>
        text.Split((char[]?)null, StringSplitOptions.RemoveEmptyEntries);

    private static InvalidDataException NamesRefused(string path) =>
        new($"The text database '{path}' holds names, which a binary database cannot store.");
}
