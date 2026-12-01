using System.Globalization;
using System.Text;

namespace Foundation.Data.Doublets.Cli.ObjectStorage;

/// <summary>
/// The metadata of an object, a part or an upload as one string, the name of a link, so equal metadata is one link:
/// <c>field=value</c> pairs joined by <c>&amp;</c>, sorted, each side percent-encoded as in URIs, such as
/// <c>etag=9a0364b9...&amp;size=11&amp;type=text%2Fplain</c>.
/// </summary>
public sealed class Descriptor
{
    private readonly List<(string Name, string Value)> _fields = [];

    public IReadOnlyList<(string Name, string Value)> Fields => _fields;

    /// <summary>
    /// Percent-encodes everything but the unreserved characters of RFC 3986, and <c>/</c> too when
    /// <paramref name="keepSlash"/>: the encoding of Signature Version 4.
    /// </summary>
    public static string PercentEncode(string text, bool keepSlash)
    {
        ArgumentNullException.ThrowIfNull(text);
        var output = new StringBuilder(text.Length);
        foreach (var value in Encoding.UTF8.GetBytes(text))
        {
            if (char.IsAsciiLetterOrDigit((char)value) || value is (byte)'-' or (byte)'_' or (byte)'.' or (byte)'~'
                || (keepSlash && value == (byte)'/'))
            {
                output.Append((char)value);
            }
            else
            {
                output.Append('%').Append(value.ToString("X2", CultureInfo.InvariantCulture));
            }
        }
        return output.ToString();
    }

    /// <summary>Decodes <c>%XX</c> escapes, and <c>+</c> as a space when <paramref name="plusIsSpace"/>.</summary>
    public static string PercentDecode(string text, bool plusIsSpace)
    {
        ArgumentNullException.ThrowIfNull(text);
        if (text.IndexOf('%', StringComparison.Ordinal) < 0 && !(plusIsSpace && text.Contains('+', StringComparison.Ordinal)))
        {
            return text;
        }
        var bytes = Encoding.UTF8.GetBytes(text);
        var output = new List<byte>(bytes.Length);
        for (var at = 0; at < bytes.Length;)
        {
            var value = bytes[at];
            if (value == (byte)'%')
            {
                if (at + 3 > bytes.Length
                    || !byte.TryParse(
                        Encoding.ASCII.GetString(bytes, at + 1, 2),
                        NumberStyles.AllowHexSpecifier,
                        CultureInfo.InvariantCulture,
                        out var decoded))
                {
                    throw S3Error.InvalidArgument("Bad percent-encoding.");
                }
                output.Add(decoded);
                at += 3;
            }
            else if (value == (byte)'+' && plusIsSpace)
            {
                output.Add((byte)' ');
                at++;
            }
            else
            {
                output.Add(value);
                at++;
            }
        }
        try
        {
            return new UTF8Encoding(false, true).GetString(output.ToArray());
        }
        catch (DecoderFallbackException)
        {
            throw S3Error.InvalidArgument("Not UTF-8.");
        }
    }

    public Descriptor With(string field, string value)
    {
        Set(field, value);
        return this;
    }

    public Descriptor With(string field, long value) => With(field, value.ToString(CultureInfo.InvariantCulture));

    public void Set(string field, string value)
    {
        var at = Find(field);
        if (at >= 0)
        {
            _fields[at] = (field, value);
        }
        else
        {
            _fields.Insert(~at, (field, value));
        }
    }

    public string? Get(string field) => Find(field) is var at && at >= 0 ? _fields[at].Value : null;

    public long Number(string field) =>
        long.TryParse(Get(field), NumberStyles.None, CultureInfo.InvariantCulture, out var value) ? value : 0;

    public string Encode() =>
        string.Join('&', _fields.Select(pair => $"{PercentEncode(pair.Name, false)}={PercentEncode(pair.Value, false)}"));

    public static Descriptor Decode(string text)
    {
        ArgumentNullException.ThrowIfNull(text);
        var descriptor = new Descriptor();
        foreach (var pair in text.Split('&', StringSplitOptions.RemoveEmptyEntries))
        {
            var equals = pair.IndexOf('=', StringComparison.Ordinal);
            var (name, value) = equals < 0 ? (pair, "") : (pair[..equals], pair[(equals + 1)..]);
            descriptor.Set(PercentDecode(name, false), PercentDecode(value, false));
        }
        return descriptor;
    }

    /// <summary>Adds the metadata as <c>type</c>, <c>meta.&lt;name&gt;</c> and <c>header.&lt;name&gt;</c> fields.</summary>
    public Descriptor WithMeta(ObjectMeta meta)
    {
        ArgumentNullException.ThrowIfNull(meta);
        if (meta.ContentType is { } contentType)
        {
            Set("type", contentType);
        }
        foreach (var (name, value) in meta.User)
        {
            Set($"meta.{name}", value);
        }
        foreach (var (name, value) in meta.Headers)
        {
            Set($"header.{name}", value);
        }
        return this;
    }

    public ObjectMeta Meta()
    {
        var user = new List<(string, string)>();
        var headers = new List<(string, string)>();
        foreach (var (name, value) in _fields)
        {
            if (name.StartsWith("meta.", StringComparison.Ordinal))
            {
                user.Add((name["meta.".Length..], value));
            }
            else if (name.StartsWith("header.", StringComparison.Ordinal))
            {
                headers.Add((name["header.".Length..], value));
            }
        }
        return new ObjectMeta { ContentType = Get("type"), User = user, Headers = headers };
    }

    public Descriptor WithParts(IEnumerable<ObjectPart> parts)
    {
        ArgumentNullException.ThrowIfNull(parts);
        Set("parts", string.Join(',', parts.Select(part => string.Create(CultureInfo.InvariantCulture, $"{part.Blob}:{part.Size}"))));
        return this;
    }

    public List<ObjectPart> Parts()
    {
        var parts = new List<ObjectPart>();
        foreach (var part in (Get("parts") ?? "").Split(','))
        {
            var colon = part.IndexOf(':', StringComparison.Ordinal);
            if (colon >= 0 && long.TryParse(part[(colon + 1)..], NumberStyles.None, CultureInfo.InvariantCulture, out var size))
            {
                parts.Add(new ObjectPart(part[..colon], size));
            }
        }
        return parts;
    }

    /// <summary>The descriptor of an object version.</summary>
    public static Descriptor OfObject(ObjectInfo info)
    {
        ArgumentNullException.ThrowIfNull(info);
        return new Descriptor()
            .With("kind", "object")
            .With("size", info.Size)
            .With("etag", info.Etag)
            .With("modified", info.LastModified)
            .WithMeta(info.Meta)
            .WithParts(info.Parts);
    }

    public ObjectInfo ToObject(string key) => new()
    {
        Key = key,
        Size = Number("size"),
        Etag = Get("etag") ?? "",
        LastModified = Number("modified"),
        Meta = Meta(),
        Parts = Parts(),
    };

    private int Find(string field)
    {
        int low = 0, high = _fields.Count - 1;
        while (low <= high)
        {
            var middle = (low + high) / 2;
            var order = string.CompareOrdinal(_fields[middle].Name, field);
            if (order == 0)
            {
                return middle;
            }
            if (order < 0)
            {
                low = middle + 1;
            }
            else
            {
                high = middle - 1;
            }
        }
        return ~low;
    }
}
