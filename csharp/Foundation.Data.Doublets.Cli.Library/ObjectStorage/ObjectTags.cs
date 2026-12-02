using System.Text;

namespace Foundation.Data.Doublets.Cli.ObjectStorage;

/// <summary>
/// Object and bucket tags: the <c>x-amz-tagging</c> header, the <c>Tagging</c> XML, and the <c>clink-tagging</c>
/// metadata entry, an <c>application/x-www-form-urlencoded</c> string sorted by key.
/// </summary>
public static class ObjectTags
{
    /// <summary>The most tags an object has.</summary>
    public const int MaxObjectTags = 10;

    /// <summary>The most tags a bucket has.</summary>
    public const int MaxBucketTags = 50;

    private static S3Error Invalid(string message) => new("InvalidTag", 400, message);

    /// <summary>Checks the S3 limits: count, key and value lengths, distinct keys.</summary>
    public static void Validate(IReadOnlyList<(string Key, string Value)> tags, int max)
    {
        ArgumentNullException.ThrowIfNull(tags);
        if (tags.Count > max)
        {
            throw Invalid($"Object tags cannot be greater than {max}");
        }
        var seen = new HashSet<string>(StringComparer.Ordinal);
        foreach (var (key, value) in tags)
        {
            if (key.Length is 0 or > 128)
            {
                throw Invalid("The TagKey you have provided is invalid");
            }
            if (value.Length > 256)
            {
                throw Invalid("The TagValue you have provided is invalid");
            }
            if (!seen.Add(key))
            {
                throw Invalid("Cannot provide multiple Tags with the same key");
            }
        }
    }

    /// <summary>The tags of an <c>x-amz-tagging</c> header (query-string form), validated.</summary>
    public static List<(string Key, string Value)> ParseHeader(string text)
    {
        ArgumentNullException.ThrowIfNull(text);
        var tags = Decode(text);
        Validate(tags, MaxObjectTags);
        return tags;
    }

    /// <summary>The tags of a <c>Tagging/TagSet/Tag{Key,Value}</c> body, validated against <paramref name="max"/>.</summary>
    public static List<(string Key, string Value)> ParseXml(string body, int max)
    {
        var root = S3Xml.Parse(body);
        if (root.Name != "Tagging" || root.Child("TagSet") is not { } set)
        {
            throw S3Xml.Malformed();
        }
        var tags = new List<(string, string)>();
        foreach (var tag in set.Children)
        {
            if (tag.Name != "Tag" || tag.TextOf("Key") is not { } key)
            {
                throw S3Xml.Malformed();
            }
            tags.Add((key, tag.TextOf("Value") ?? ""));
        }
        Validate(tags, max);
        return tags;
    }

    /// <summary>The <c>Tagging</c> document of <paramref name="tags"/>.</summary>
    public static string Xml(IReadOnlyList<(string Key, string Value)> tags)
    {
        ArgumentNullException.ThrowIfNull(tags);
        var xml = new XmlWriter("Tagging").Start("TagSet");
        foreach (var (key, value) in tags)
        {
            xml.Start("Tag").Leaf("Key", key).Leaf("Value", value).End();
        }
        return xml.Finish();
    }

    /// <summary>The <c>clink-tagging</c> value of <paramref name="tags"/>: sorted by key, form-encoded.</summary>
    public static string Encode(IEnumerable<(string Key, string Value)> tags)
    {
        ArgumentNullException.ThrowIfNull(tags);
        return string.Join(
            '&',
            tags.OrderBy(tag => tag.Key, StringComparer.Ordinal).Select(tag => $"{FormEncode(tag.Key)}={FormEncode(tag.Value)}"));
    }

    /// <summary>The tags of a form-encoded string (<c>clink-tagging</c> or <c>x-amz-tagging</c>); none for null.</summary>
    public static List<(string Key, string Value)> Decode(string? text)
    {
        var tags = new List<(string, string)>();
        if (string.IsNullOrEmpty(text))
        {
            return tags;
        }
        foreach (var pair in text.Split('&'))
        {
            if (pair.Length == 0)
            {
                continue;
            }
            var equals = pair.IndexOf('=', StringComparison.Ordinal);
            var (key, value) = equals < 0 ? (pair, "") : (pair[..equals], pair[(equals + 1)..]);
            tags.Add((Descriptor.PercentDecode(key, true), Descriptor.PercentDecode(value, true)));
        }
        return tags;
    }

    /// <summary>
    /// <c>application/x-www-form-urlencoded</c> as browsers, Rust's <c>form_urlencoded</c> and JavaScript's
    /// <c>URLSearchParams</c> write it: letters, digits and <c>*-._</c> stay, a space is <c>+</c>.
    /// </summary>
    public static string FormEncode(string text)
    {
        ArgumentNullException.ThrowIfNull(text);
        var output = new StringBuilder(text.Length);
        foreach (var b in Encoding.UTF8.GetBytes(text))
        {
            var c = (char)b;
            if (char.IsAsciiLetterOrDigit(c) || c is '*' or '-' or '.' or '_')
            {
                output.Append(c);
            }
            else if (c == ' ')
            {
                output.Append('+');
            }
            else
            {
                output.Append('%').Append(b.ToString("X2", System.Globalization.CultureInfo.InvariantCulture));
            }
        }
        return output.ToString();
    }
}
