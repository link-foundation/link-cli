using System.Globalization;

namespace Foundation.Data.Doublets.Cli.ObjectStorage;

/// <summary>One lifecycle rule: a filter and the actions that have an effect.</summary>
public sealed record LifecycleRule
{
    public string? Id { get; init; }

    public bool Enabled { get; init; }

    public string Prefix { get; init; } = "";

    public IReadOnlyList<(string Key, string Value)> Tags { get; init; } = [];

    public long? SizeGreaterThan { get; init; }

    public long? SizeLessThan { get; init; }

    public long? ExpirationDays { get; init; }

    /// <summary>The expiration date, in milliseconds since the epoch.</summary>
    public long? ExpirationDate { get; init; }

    public bool ExpiredObjectDeleteMarker { get; init; }

    public long? NoncurrentDays { get; init; }

    public int? NewerNoncurrentVersions { get; init; }

    public long? AbortDays { get; init; }

    /// <summary>Whether a version of <paramref name="key"/> with these tags and size passes the filter.</summary>
    public bool Matches(string key, IReadOnlyList<(string Key, string Value)> tags, long size)
    {
        ArgumentNullException.ThrowIfNull(key);
        ArgumentNullException.ThrowIfNull(tags);
        return key.StartsWith(Prefix, StringComparison.Ordinal)
            && Tags.All(tags.Contains)
            && (SizeGreaterThan is not { } greater || size > greater)
            && (SizeLessThan is not { } less || size < less);
    }
}

/// <summary>A parsed and checked <c>LifecycleConfiguration</c> (features specification, section 2.4).</summary>
public sealed class LifecycleConfiguration
{
    private static readonly string[] RuleElements =
    [
        "ID", "Status", "Prefix", "Filter", "Expiration", "NoncurrentVersionExpiration", "AbortIncompleteMultipartUpload",
        "Transition", "NoncurrentVersionTransition",
    ];

    public IReadOnlyList<LifecycleRule> Rules { get; }

    private LifecycleConfiguration(IReadOnlyList<LifecycleRule> rules) => Rules = rules;

    private static long Number(XmlElement element, string name, bool positive)
    {
        var text = element.TextOf(name)?.Trim();
        if (!long.TryParse(text, NumberStyles.AllowLeadingSign, CultureInfo.InvariantCulture, out var value))
        {
            throw S3Xml.Malformed();
        }
        if (positive && value <= 0)
        {
            throw S3Error.InvalidArgument($"'{name}' for {element.Name} action must be a positive integer");
        }
        return value;
    }

    private static void Only(XmlElement element, params string[] names)
    {
        if (element.Children.Any(child => !names.Contains(child.Name)))
        {
            throw S3Xml.Malformed();
        }
    }

    private static (string Key, string Value) Tag(XmlElement tag)
    {
        Only(tag, "Key", "Value");
        return tag.TextOf("Key") is { } key ? (key, tag.TextOf("Value") ?? "") : throw S3Xml.Malformed();
    }

    /// <summary>Parses and checks a document: any other shape is <c>MalformedXML</c>, a non-positive day count is <c>InvalidArgument</c>.</summary>
    public static LifecycleConfiguration Parse(string document)
    {
        var root = S3Xml.Parse(document);
        if (root.Name != "LifecycleConfiguration" || root.Children.Any(child => child.Name != "Rule"))
        {
            throw S3Xml.Malformed();
        }
        var rules = root.All("Rule").Select(ParseRule).ToList();
        if (rules.Count is 0 or > 1000)
        {
            throw S3Xml.Malformed();
        }
        return new LifecycleConfiguration(rules);
    }

    private static LifecycleRule ParseRule(XmlElement rule)
    {
        Only(rule, RuleElements);
        if (rule.Children.GroupBy(child => child.Name).Any(group => group.Count() > 1))
        {
            throw S3Xml.Malformed();
        }
        var status = rule.TextOf("Status")?.Trim();
        if (status is not ("Enabled" or "Disabled"))
        {
            throw S3Xml.Malformed();
        }
        if (rule.TextOf("ID") is { Length: > 255 })
        {
            throw S3Error.InvalidArgument("ID length should not exceed allowed limit of 255");
        }
        var parsed = new LifecycleRule { Id = rule.TextOf("ID"), Enabled = status == "Enabled" };
        if ((rule.Child("Prefix") is null) == (rule.Child("Filter") is null) && rule.Child("Prefix") is not null)
        {
            throw S3Xml.Malformed();
        }
        if (rule.Child("Prefix") is not null)
        {
            parsed = parsed with { Prefix = rule.TextOf("Prefix") ?? "" };
        }
        else if (rule.Child("Filter") is { } filter)
        {
            parsed = Filter(parsed, filter);
        }
        if (rule.Child("Expiration") is { } expiration)
        {
            Only(expiration, "Days", "Date", "ExpiredObjectDeleteMarker");
            if (expiration.Children.Count != 1)
            {
                throw S3Xml.Malformed();
            }
            if (expiration.Child("Days") is not null)
            {
                parsed = parsed with { ExpirationDays = Number(expiration, "Days", true) };
            }
            else if (expiration.TextOf("Date") is { } date)
            {
                parsed = parsed with { ExpirationDate = S3Time.ParseIso8601(date.Trim()) ?? throw S3Xml.Malformed() };
            }
            else
            {
                parsed = parsed with
                {
                    ExpiredObjectDeleteMarker = expiration.TextOf("ExpiredObjectDeleteMarker")?.Trim() switch
                    {
                        "true" => true,
                        "false" => false,
                        _ => throw S3Xml.Malformed(),
                    },
                };
            }
        }
        if (rule.Child("NoncurrentVersionExpiration") is { } noncurrent)
        {
            Only(noncurrent, "NoncurrentDays", "NewerNoncurrentVersions");
            parsed = parsed with { NoncurrentDays = Number(noncurrent, "NoncurrentDays", true) };
            if (noncurrent.Child("NewerNoncurrentVersions") is not null)
            {
                parsed = parsed with { NewerNoncurrentVersions = (int)Math.Min(Number(noncurrent, "NewerNoncurrentVersions", true), int.MaxValue) };
            }
        }
        if (rule.Child("AbortIncompleteMultipartUpload") is { } abort)
        {
            Only(abort, "DaysAfterInitiation");
            parsed = parsed with { AbortDays = Number(abort, "DaysAfterInitiation", true) };
        }
        var actions = new[] { "Expiration", "NoncurrentVersionExpiration", "AbortIncompleteMultipartUpload", "Transition", "NoncurrentVersionTransition" };
        if (!actions.Any(name => rule.Child(name) is not null))
        {
            throw S3Xml.Malformed();
        }
        return parsed;
    }

    private static LifecycleRule Filter(LifecycleRule rule, XmlElement filter)
    {
        Only(filter, "Prefix", "Tag", "ObjectSizeGreaterThan", "ObjectSizeLessThan", "And");
        if (filter.Children.Count > 1)
        {
            throw S3Xml.Malformed();
        }
        var condition = filter.Child("And") ?? filter;
        if (condition != filter)
        {
            Only(condition, "Prefix", "Tag", "ObjectSizeGreaterThan", "ObjectSizeLessThan");
        }
        var tags = condition.All("Tag").Select(Tag).ToList();
        if (condition == filter && tags.Count > 1)
        {
            throw S3Xml.Malformed();
        }
        return rule with
        {
            Prefix = condition.TextOf("Prefix") ?? "",
            Tags = tags,
            SizeGreaterThan = condition.Child("ObjectSizeGreaterThan") is null ? null : Number(condition, "ObjectSizeGreaterThan", false),
            SizeLessThan = condition.Child("ObjectSizeLessThan") is null ? null : Number(condition, "ObjectSizeLessThan", false),
        };
    }
}
