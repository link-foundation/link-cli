using System.Net;
using System.Net.Sockets;
using System.Text.Json;

namespace Foundation.Data.Doublets.Cli.ObjectStorage;

/// <summary>What a request looks like to a bucket policy.</summary>
public sealed record PolicyRequest
{
    /// <summary>The <c>s3:...</c> action.</summary>
    public required string Action { get; init; }

    /// <summary>The <c>arn:aws:s3:::bucket[/key]</c> resource.</summary>
    public required string Resource { get; init; }

    /// <summary>The access key of an authenticated request; null when it is anonymous.</summary>
    public string? AccessKey { get; init; }

    public bool Secure { get; init; }

    public IPAddress? SourceIp { get; init; }

    /// <summary>The <c>prefix</c> query parameter of a listing, for <c>s3:prefix</c>.</summary>
    public string? Prefix { get; init; }
}

/// <summary>The verdict of a policy on one request.</summary>
public enum PolicyVerdict
{
    /// <summary>No statement matched.</summary>
    None,

    /// <summary>An <c>Allow</c> statement matched and no <c>Deny</c>.</summary>
    Allow,

    /// <summary>A <c>Deny</c> statement matched.</summary>
    Deny,
}

/// <summary>A parsed and checked bucket policy (features specification, section 4.1).</summary>
public sealed class BucketPolicy
{
    /// <summary>The largest policy document, in bytes.</summary>
    public const int MaxSize = 20 * 1024;

    private static readonly string[] Operators = ["StringEquals", "StringNotEquals", "StringLike", "StringNotLike", "Bool", "IpAddress", "NotIpAddress"];

    private static readonly string[] ConditionKeys = ["aws:SecureTransport", "aws:SourceIp", "s3:prefix", "aws:username"];

    private static readonly string[] StatementFields = ["Sid", "Effect", "Principal", "Action", "NotAction", "Resource", "NotResource", "Condition"];

    private sealed record Condition(string Operator, string Key, IReadOnlyList<string> Values);

    private sealed record Statement(
        bool Deny,
        IReadOnlyList<string>? Principals,
        IReadOnlyList<string> Actions,
        bool NotAction,
        IReadOnlyList<string> Resources,
        bool NotResource,
        IReadOnlyList<Condition> Conditions);

    private readonly IReadOnlyList<Statement> _statements;

    private BucketPolicy(IReadOnlyList<Statement> statements) => _statements = statements;

    /// <summary>The <c>400 MalformedPolicy</c> error.</summary>
    public static S3Error Malformed(string message) => new("MalformedPolicy", 400, message);

    private static List<string> Strings(JsonElement element, string field)
    {
        var values = new List<string>();
        if (element.ValueKind == JsonValueKind.String)
        {
            values.Add(element.GetString()!);
        }
        else if (element.ValueKind == JsonValueKind.Array)
        {
            foreach (var item in element.EnumerateArray())
            {
                values.Add(item.ValueKind == JsonValueKind.String ? item.GetString()! : throw Malformed($"{field} must be a string or an array of strings"));
            }
        }
        else if (element.ValueKind is JsonValueKind.True or JsonValueKind.False or JsonValueKind.Number)
        {
            values.Add(element.GetRawText());
        }
        else
        {
            throw Malformed($"{field} must be a string or an array of strings");
        }
        return values.Count > 0 ? values : throw Malformed($"{field} must not be empty");
    }

    /// <summary>Parses and checks <paramref name="json"/> as the policy of <paramref name="bucket"/>.</summary>
    public static BucketPolicy Parse(string json, string bucket)
    {
        ArgumentNullException.ThrowIfNull(json);
        ArgumentNullException.ThrowIfNull(bucket);
        if (System.Text.Encoding.UTF8.GetByteCount(json) > MaxSize)
        {
            throw Malformed("Policy exceeds the maximum allowed document size.");
        }
        JsonDocument document;
        try
        {
            document = JsonDocument.Parse(json);
        }
        catch (JsonException)
        {
            throw Malformed("Policies must be valid JSON and the first byte must be '{'");
        }
        using (document)
        {
            var root = document.RootElement;
            if (root.ValueKind != JsonValueKind.Object)
            {
                throw Malformed("Policies must be valid JSON and the first byte must be '{'");
            }
            foreach (var property in root.EnumerateObject())
            {
                if (property.Name is not ("Version" or "Statement" or "Id"))
                {
                    throw Malformed($"Unknown field {property.Name}");
                }
            }
            if (!root.TryGetProperty("Statement", out var statements))
            {
                throw Malformed("Missing required field Statement");
            }
            var list = statements.ValueKind switch
            {
                JsonValueKind.Object => [statements],
                JsonValueKind.Array => statements.EnumerateArray().ToList(),
                _ => throw Malformed("Statement must be an object or an array"),
            };
            if (list.Count == 0)
            {
                throw Malformed("Could not parse the policy: Statement is empty!");
            }
            return new BucketPolicy(list.Select(item => ParseStatement(item, bucket)).ToList());
        }
    }

    private static Statement ParseStatement(JsonElement statement, string bucket)
    {
        if (statement.ValueKind != JsonValueKind.Object)
        {
            throw Malformed("Statement must be an object");
        }
        foreach (var property in statement.EnumerateObject())
        {
            if (property.Name == "NotPrincipal")
            {
                throw Malformed("NotPrincipal is not supported");
            }
            if (!StatementFields.Contains(property.Name))
            {
                throw Malformed($"Unknown field {property.Name}");
            }
        }
        var effect = statement.TryGetProperty("Effect", out var effectElement) ? effectElement.GetString() : null;
        if (effect is not ("Allow" or "Deny"))
        {
            throw Malformed("Invalid effect: " + (effect ?? "missing"));
        }
        if (!statement.TryGetProperty("Principal", out var principal))
        {
            throw Malformed("Missing required field Principal");
        }
        var principals = Principals(principal);
        var hasAction = statement.TryGetProperty("Action", out var action);
        var hasNotAction = statement.TryGetProperty("NotAction", out var notAction);
        if (hasAction == hasNotAction)
        {
            throw Malformed("A statement needs exactly one of Action and NotAction");
        }
        var actions = Strings(hasAction ? action : notAction, "Action");
        if (actions.Any(item => item != "*" && !item.StartsWith("s3:", StringComparison.OrdinalIgnoreCase)))
        {
            throw Malformed("Policy has invalid action");
        }
        var hasResource = statement.TryGetProperty("Resource", out var resource);
        var hasNotResource = statement.TryGetProperty("NotResource", out var notResource);
        if (hasResource == hasNotResource)
        {
            throw Malformed("A statement needs exactly one of Resource and NotResource");
        }
        var resources = Strings(hasResource ? resource : notResource, "Resource");
        foreach (var item in resources)
        {
            var name = item.StartsWith("arn:aws:s3:::", StringComparison.Ordinal) ? item["arn:aws:s3:::".Length..] : null;
            var slash = name?.IndexOf('/', StringComparison.Ordinal) ?? -1;
            var named = slash < 0 ? name : name![..slash];
            if (named is null || !Match(named, bucket, false))
            {
                throw Malformed("Policy has invalid resource");
            }
        }
        var conditions = new List<Condition>();
        if (statement.TryGetProperty("Condition", out var condition))
        {
            if (condition.ValueKind != JsonValueKind.Object)
            {
                throw Malformed("Condition must be an object");
            }
            foreach (var op in condition.EnumerateObject())
            {
                if (!Operators.Contains(op.Name))
                {
                    throw Malformed($"Unsupported condition operator {op.Name}");
                }
                if (op.Value.ValueKind != JsonValueKind.Object)
                {
                    throw Malformed($"Condition operator {op.Name} must hold an object");
                }
                foreach (var key in op.Value.EnumerateObject())
                {
                    var known = ConditionKeys.FirstOrDefault(item => string.Equals(item, key.Name, StringComparison.OrdinalIgnoreCase))
                        ?? throw Malformed($"Unsupported condition key {key.Name}");
                    var values = Strings(key.Value, key.Name);
                    if (op.Name is "IpAddress" or "NotIpAddress")
                    {
                        if (known != "aws:SourceIp" || values.Any(value => Cidr(value) is null))
                        {
                            throw Malformed($"Invalid IP address condition {key.Name}");
                        }
                    }
                    conditions.Add(new Condition(op.Name, known, values));
                }
            }
        }
        return new Statement(effect == "Deny", principals, actions, hasNotAction, resources, hasNotResource, conditions);
    }

    /// <summary>The principals of a statement; null stands for everyone.</summary>
    private static List<string>? Principals(JsonElement principal)
    {
        if (principal.ValueKind == JsonValueKind.String)
        {
            return principal.GetString() == "*" ? null : throw Malformed("Invalid principal in policy");
        }
        if (principal.ValueKind != JsonValueKind.Object)
        {
            throw Malformed("Invalid principal in policy");
        }
        List<string>? output = [];
        foreach (var property in principal.EnumerateObject())
        {
            if (property.Name != "AWS")
            {
                throw Malformed($"Unsupported principal {property.Name}");
            }
            var values = Strings(property.Value, "Principal");
            output = values.Contains("*") ? null : values;
        }
        return output is { Count: 0 } ? throw Malformed("Invalid principal in policy") : output;
    }

    /// <summary>The address and prefix length of a CIDR (or of one address), or null.</summary>
    private static (IPAddress Address, int Bits)? Cidr(string text)
    {
        var slash = text.IndexOf('/', StringComparison.Ordinal);
        if (!IPAddress.TryParse(slash < 0 ? text : text[..slash], out var address))
        {
            return null;
        }
        var max = address.AddressFamily == AddressFamily.InterNetwork ? 32 : 128;
        if (slash < 0)
        {
            return (address, max);
        }
        return int.TryParse(text[(slash + 1)..], System.Globalization.NumberStyles.None, System.Globalization.CultureInfo.InvariantCulture, out var bits) && bits <= max
            ? (address, bits)
            : null;
    }

    private static bool InCidr(IPAddress? address, string cidr)
    {
        if (address is null || Cidr(cidr) is not var (network, bits))
        {
            return false;
        }
        if (address.IsIPv4MappedToIPv6 && network.AddressFamily == AddressFamily.InterNetwork)
        {
            address = address.MapToIPv4();
        }
        if (address.AddressFamily != network.AddressFamily)
        {
            return false;
        }
        var a = address.GetAddressBytes();
        var b = network.GetAddressBytes();
        for (var bit = 0; bit < bits; bit++)
        {
            var mask = 0x80 >> (bit % 8);
            if ((a[bit / 8] & mask) != (b[bit / 8] & mask))
            {
                return false;
            }
        }
        return true;
    }

    /// <summary>Wildcard matching: <c>*</c> is any run of characters, <c>?</c> one character.</summary>
    public static bool Match(string pattern, string text, bool ignoreCase)
    {
        ArgumentNullException.ThrowIfNull(pattern);
        ArgumentNullException.ThrowIfNull(text);
        if (ignoreCase)
        {
            pattern = pattern.ToLowerInvariant();
            text = text.ToLowerInvariant();
        }
        int p = 0, t = 0, star = -1, mark = 0;
        while (t < text.Length)
        {
            if (p < pattern.Length && (pattern[p] == '?' || pattern[p] == text[t]))
            {
                p++;
                t++;
            }
            else if (p < pattern.Length && pattern[p] == '*')
            {
                star = p++;
                mark = t;
            }
            else if (star >= 0)
            {
                p = star + 1;
                t = ++mark;
            }
            else
            {
                return false;
            }
        }
        while (p < pattern.Length && pattern[p] == '*')
        {
            p++;
        }
        return p == pattern.Length;
    }

    private static bool PrincipalMatches(IReadOnlyList<string>? principals, string? accessKey)
    {
        if (principals is null)
        {
            return true;
        }
        if (accessKey is null)
        {
            return false;
        }
        return principals.Any(item =>
        {
            var cut = Math.Max(item.LastIndexOf('/'), item.LastIndexOf(':'));
            return item == accessKey || (cut >= 0 && item[(cut + 1)..] == accessKey);
        });
    }

    private static bool ConditionHolds(Condition condition, PolicyRequest request)
    {
        string? value = condition.Key switch
        {
            "aws:SecureTransport" => request.Secure ? "true" : "false",
            "aws:SourceIp" => request.SourceIp?.ToString(),
            "s3:prefix" => request.Prefix,
            "aws:username" => request.AccessKey,
            _ => null,
        };
        var negated = condition.Operator is "StringNotEquals" or "StringNotLike" or "NotIpAddress";
        if (value is null)
        {
            return negated;
        }
        var any = condition.Operator switch
        {
            "StringEquals" or "StringNotEquals" => condition.Values.Any(item => item == value),
            "StringLike" or "StringNotLike" => condition.Values.Any(item => Match(item, value, false)),
            "Bool" => condition.Values.Any(item => string.Equals(item, value, StringComparison.OrdinalIgnoreCase)),
            _ => condition.Values.Any(item => InCidr(request.SourceIp, item)),
        };
        return negated ? !any : any;
    }

    private static bool Applies(Statement statement, PolicyRequest request) =>
        PrincipalMatches(statement.Principals, request.AccessKey)
        && statement.Actions.Any(item => Match(item, request.Action, true)) != statement.NotAction
        && statement.Resources.Any(item => Match(item, request.Resource, false)) != statement.NotResource
        && statement.Conditions.All(condition => ConditionHolds(condition, request));

    /// <summary>The verdict of this policy on <paramref name="request"/>.</summary>
    public PolicyVerdict Evaluate(PolicyRequest request)
    {
        ArgumentNullException.ThrowIfNull(request);
        var verdict = PolicyVerdict.None;
        foreach (var statement in _statements.Where(item => Applies(item, request)))
        {
            if (statement.Deny)
            {
                return PolicyVerdict.Deny;
            }
            verdict = PolicyVerdict.Allow;
        }
        return verdict;
    }
}
