using System.Globalization;

namespace Foundation.Data.Doublets.Cli.ObjectStorage;

/// <summary>One CORS rule.</summary>
public sealed record CorsRule(
    IReadOnlyList<string> Methods,
    IReadOnlyList<string> Origins,
    IReadOnlyList<string> Headers,
    IReadOnlyList<string> ExposeHeaders,
    long? MaxAgeSeconds);

/// <summary>A parsed and checked <c>CORSConfiguration</c> (features specification, section 4.2).</summary>
public sealed class CorsConfiguration
{
    private static readonly string[] Methods = ["GET", "PUT", "POST", "DELETE", "HEAD"];

    /// <summary>The <c>Vary</c> header of a preflight answer.</summary>
    public const string Vary = "Origin, Access-Control-Request-Headers, Access-Control-Request-Method";

    /// <summary>The message of the <c>403 AccessForbidden</c> preflight refusal.</summary>
    public const string ForbiddenMessage =
        "CORSResponse: This CORS request is not allowed. This is usually because the evaluation of Origin, request method / "
        + "Access-Control-Request-Method or Access-Control-Request-Headers are not whitelisted by the resource's CORS spec.";

    public IReadOnlyList<CorsRule> Rules { get; }

    private CorsConfiguration(IReadOnlyList<CorsRule> rules) => Rules = rules;

    private static S3Error Invalid(string message) => new("InvalidRequest", 400, message);

    /// <summary>Parses and checks a document: a wrong shape is <c>MalformedXML</c>, a wrong value <c>InvalidRequest</c>.</summary>
    public static CorsConfiguration Parse(string document)
    {
        var root = S3Xml.Parse(document);
        if (root.Name != "CORSConfiguration" || root.Children.Any(child => child.Name != "CORSRule"))
        {
            throw S3Xml.Malformed();
        }
        var rules = new List<CorsRule>();
        foreach (var rule in root.Children)
        {
            if (rule.Children.Any(child => child.Name is not ("ID" or "AllowedMethod" or "AllowedOrigin" or "AllowedHeader" or "ExposeHeader" or "MaxAgeSeconds")))
            {
                throw S3Xml.Malformed();
            }
            var methods = rule.All("AllowedMethod").Select(item => item.Content.Trim()).ToList();
            var origins = rule.All("AllowedOrigin").Select(item => item.Content.Trim()).ToList();
            var headers = rule.All("AllowedHeader").Select(item => item.Content.Trim()).ToList();
            var expose = rule.All("ExposeHeader").Select(item => item.Content.Trim()).ToList();
            if (methods.Count == 0 || origins.Count == 0)
            {
                throw S3Xml.Malformed();
            }
            if (methods.FirstOrDefault(method => !Methods.Contains(method)) is { } bad)
            {
                throw Invalid($"Found unsupported HTTP method in CORS config. Unsupported method is {bad}");
            }
            if (origins.FirstOrDefault(origin => origin.Count(c => c == '*') > 1) is { } origin)
            {
                throw Invalid($"AllowedOrigin \"{origin}\" can not have more than one wildcard.");
            }
            if (headers.FirstOrDefault(header => header.Count(c => c == '*') > 1) is { } header)
            {
                throw Invalid($"AllowedHeader \"{header}\" can not have more than one wildcard.");
            }
            long? maxAge = null;
            if (rule.TextOf("MaxAgeSeconds") is { } text)
            {
                maxAge = long.TryParse(text.Trim(), NumberStyles.AllowLeadingSign, CultureInfo.InvariantCulture, out var value)
                    ? value
                    : throw S3Xml.Malformed();
            }
            rules.Add(new CorsRule(methods, origins, headers, expose, maxAge));
        }
        if (rules.Count is 0 or > 100)
        {
            throw S3Xml.Malformed();
        }
        return new CorsConfiguration(rules);
    }

    /// <summary>The first rule that matches the origin and method, with the origin pattern that matched.</summary>
    public (CorsRule Rule, string OriginPattern)? Find(string origin, string method, IReadOnlyList<string>? requestHeaders)
    {
        ArgumentNullException.ThrowIfNull(origin);
        ArgumentNullException.ThrowIfNull(method);
        foreach (var rule in Rules)
        {
            if (!rule.Methods.Contains(method))
            {
                continue;
            }
            var pattern = rule.Origins.FirstOrDefault(item => BucketPolicy.Match(item, origin, false));
            if (pattern is null)
            {
                continue;
            }
            if (requestHeaders is not null
                && !requestHeaders.All(name => rule.Headers.Any(item => BucketPolicy.Match(item, name, true))))
            {
                continue;
            }
            return (rule, pattern);
        }
        return null;
    }

    /// <summary>The CORS answer headers of a rule, with or without <c>Access-Control-Allow-Headers</c>.</summary>
    public static List<(string Name, string Value)> Headers(CorsRule rule, string pattern, string origin, IReadOnlyList<string>? requestHeaders)
    {
        ArgumentNullException.ThrowIfNull(rule);
        var star = pattern == "*";
        var output = new List<(string, string)>
        {
            ("Access-Control-Allow-Origin", star ? "*" : origin),
            ("Access-Control-Allow-Methods", string.Join(", ", rule.Methods)),
        };
        if (requestHeaders is { Count: > 0 })
        {
            output.Add(("Access-Control-Allow-Headers", string.Join(", ", requestHeaders)));
        }
        if (rule.ExposeHeaders.Count > 0)
        {
            output.Add(("Access-Control-Expose-Headers", string.Join(", ", rule.ExposeHeaders)));
        }
        if (rule.MaxAgeSeconds is { } maxAge)
        {
            output.Add(("Access-Control-Max-Age", maxAge.ToString(CultureInfo.InvariantCulture)));
        }
        if (!star)
        {
            output.Add(("Access-Control-Allow-Credentials", "true"));
        }
        output.Add(("Vary", Vary));
        return output;
    }
}
