using System.Globalization;
using System.Text;

namespace Foundation.Data.Doublets.Cli.ObjectStorage;

/// <summary>
/// The little XML S3 speaks: escaping for responses and a small element tree parser for request bodies
/// (<c>CompleteMultipartUpload</c>, <c>Delete</c>) and for the responses <see cref="S3ClientStore"/> reads.
/// </summary>
public static class S3Xml
{
    public const string Declaration = "<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n";
    public const string Namespace = "http://s3.amazonaws.com/doc/2006-03-01/";

    /// <summary>Escapes text for an XML element or attribute.</summary>
    public static string Escape(string text)
    {
        ArgumentNullException.ThrowIfNull(text);
        var escaped = new StringBuilder(text.Length);
        foreach (var character in text)
        {
            _ = character switch
            {
                '&' => escaped.Append("&amp;"),
                '<' => escaped.Append("&lt;"),
                '>' => escaped.Append("&gt;"),
                '"' => escaped.Append("&quot;"),
                '\'' => escaped.Append("&apos;"),
                '\r' => escaped.Append("&#13;"),
                _ => escaped.Append(character),
            };
        }
        return escaped.ToString();
    }

    /// <summary><c>&lt;name&gt;escaped text&lt;/name&gt;</c>.</summary>
    public static string Element(string name, string text) => $"<{name}>{Escape(text)}</{name}>";

    /// <summary>The <c>400 MalformedXML</c> of a body that does not parse or has the wrong shape.</summary>
    public static S3Error Malformed() => new(
        "MalformedXML",
        400,
        "The XML you provided was not well-formed or did not validate against our published schema.");

    private static string Unescape(string text)
    {
        var at = text.IndexOf('&', StringComparison.Ordinal);
        if (at < 0)
        {
            return text;
        }
        var result = new StringBuilder(text.Length);
        var rest = 0;
        while (at >= 0)
        {
            result.Append(text, rest, at - rest);
            var end = text.IndexOf(';', at);
            if (end < 0)
            {
                throw Malformed();
            }
            var entity = text[(at + 1)..end];
            switch (entity)
            {
                case "amp": result.Append('&'); break;
                case "lt": result.Append('<'); break;
                case "gt": result.Append('>'); break;
                case "quot": result.Append('"'); break;
                case "apos": result.Append('\''); break;
                default:
                    int code;
                    var parsed = entity.StartsWith("#x", StringComparison.Ordinal)
                        ? int.TryParse(entity.AsSpan(2), NumberStyles.AllowHexSpecifier, CultureInfo.InvariantCulture, out code)
                        : entity.StartsWith('#')
                            ? int.TryParse(entity.AsSpan(1), NumberStyles.None, CultureInfo.InvariantCulture, out code)
                            : (code = 0) != 0;
                    if (!parsed || code < 0 || code > 0x10FFFF || code is >= 0xD800 and <= 0xDFFF)
                    {
                        throw Malformed();
                    }
                    result.Append(char.ConvertFromUtf32(code));
                    break;
            }
            rest = end + 1;
            at = text.IndexOf('&', rest);
        }
        result.Append(text, rest, text.Length - rest);
        return result.ToString();
    }

    private static string LocalName(string tag)
    {
        var name = tag.Split((char[]?)null, StringSplitOptions.RemoveEmptyEntries).FirstOrDefault() ?? "";
        var colon = name.LastIndexOf(':');
        return colon < 0 ? name : name[(colon + 1)..];
    }

    /// <summary>
    /// Parses a document into its root element. Declarations, comments and processing instructions are skipped;
    /// attributes are ignored, as S3 bodies carry their data in elements.
    /// </summary>
    public static XmlElement Parse(string document)
    {
        ArgumentNullException.ThrowIfNull(document);
        var stack = new List<XmlElement> { new() };
        var position = 0;
        int at;
        while ((at = document.IndexOf('<', position)) >= 0)
        {
            stack[^1].Text.Append(Unescape(document[position..at]));
            position = at;
            if (string.CompareOrdinal(document, position, "<![CDATA[", 0, 9) == 0)
            {
                var close = document.IndexOf("]]>", position + 9, StringComparison.Ordinal);
                if (close < 0)
                {
                    throw Malformed();
                }
                stack[^1].Text.Append(document, position + 9, close - position - 9);
                position = close + 3;
                continue;
            }
            if (string.CompareOrdinal(document, position, "<!--", 0, 4) == 0)
            {
                var close = document.IndexOf("-->", position, StringComparison.Ordinal);
                if (close < 0)
                {
                    throw Malformed();
                }
                position = close + 3;
                continue;
            }
            var end = document.IndexOf('>', position);
            if (end < 0)
            {
                throw Malformed();
            }
            var tag = document[(position + 1)..end];
            position = end + 1;
            if (tag.StartsWith('?') || tag.StartsWith('!'))
            {
                continue;
            }
            if (tag.StartsWith('/'))
            {
                var element = stack[^1];
                stack.RemoveAt(stack.Count - 1);
                if (element.Name != LocalName(tag[1..]) || stack.Count == 0)
                {
                    throw Malformed();
                }
                stack[^1].Children.Add(element);
            }
            else if (tag.EndsWith('/'))
            {
                stack[^1].Children.Add(new XmlElement { Name = LocalName(tag[..^1]) });
            }
            else
            {
                stack.Add(new XmlElement { Name = LocalName(tag) });
            }
            if (stack.Count > 64)
            {
                throw Malformed();
            }
        }
        if (stack.Count != 1 || !string.IsNullOrWhiteSpace(document[position..]))
        {
            throw Malformed();
        }
        if (stack[0].Children.Count != 1)
        {
            throw Malformed();
        }
        return stack[0].Children[0];
    }

    /// <summary>The XML body of an error response.</summary>
    public static string ErrorBody(S3Error error, string resource, string requestId)
    {
        ArgumentNullException.ThrowIfNull(error);
        return $"{Declaration}<Error><Code>{Escape(error.Code)}</Code><Message>{Escape(error.Message)}</Message>"
            + $"<Resource>{Escape(resource)}</Resource><RequestId>{Escape(requestId)}</RequestId></Error>";
    }
}

/// <summary>An XML document builder for responses.</summary>
public sealed class XmlWriter
{
    private readonly StringBuilder _text = new(S3Xml.Declaration);
    private readonly Stack<string> _open = new();

    /// <summary>A document whose root element carries the S3 namespace.</summary>
    public XmlWriter(string root)
    {
        _text.Append('<').Append(root).Append(" xmlns=\"").Append(S3Xml.Namespace).Append("\">");
        _open.Push(root);
    }

    public XmlWriter Start(string name)
    {
        _text.Append('<').Append(name).Append('>');
        _open.Push(name);
        return this;
    }

    public XmlWriter End()
    {
        if (_open.TryPop(out var name))
        {
            _text.Append("</").Append(name).Append('>');
        }
        return this;
    }

    public XmlWriter Leaf(string name, string text)
    {
        _text.Append(S3Xml.Element(name, text));
        return this;
    }

    public XmlWriter Leaf(string name, long value) => Leaf(name, value.ToString(CultureInfo.InvariantCulture));

    /// <summary>Appends already-escaped markup.</summary>
    public XmlWriter Raw(string markup)
    {
        _text.Append(markup);
        return this;
    }

    public string Finish()
    {
        while (_open.Count > 0)
        {
            End();
        }
        return _text.ToString();
    }
}

/// <summary>A parsed element: its local name (no namespace prefix), its children and its text.</summary>
public sealed class XmlElement
{
    public string Name { get; init; } = "";

    public List<XmlElement> Children { get; } = [];

    internal StringBuilder Text { get; } = new();

    public string Content => Text.ToString();

    public XmlElement? Child(string name) => Children.FirstOrDefault(child => child.Name == name);

    public IEnumerable<XmlElement> All(string name) => Children.Where(child => child.Name == name);

    /// <summary>The text of the first child named <paramref name="name"/>.</summary>
    public string? TextOf(string name) => Child(name)?.Content;
}
