using System.Globalization;

namespace Foundation.Data.Doublets.Cli.ObjectStorage;

/// <summary>
/// The dates of the S3 wire: ISO 8601 in XML, RFC 1123 in headers and the basic <c>20130524T000000Z</c> form of
/// Signature Version 4. Times are milliseconds since the Unix epoch.
/// </summary>
public static class S3Time
{
    private static readonly string[] Months =
        ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

    private static DateTime At(long millis) => DateTime.UnixEpoch.AddMilliseconds(millis);

    /// <summary><c>2009-10-12T17:50:30.000Z</c></summary>
    public static string Iso8601(long millis) =>
        At(millis).ToString("yyyy-MM-dd'T'HH:mm:ss.fff'Z'", CultureInfo.InvariantCulture);

    /// <summary><c>Mon, 12 Oct 2009 17:50:30 GMT</c></summary>
    public static string Rfc1123(long millis) =>
        At(millis).ToString("ddd, dd MMM yyyy HH:mm:ss 'GMT'", CultureInfo.InvariantCulture);

    /// <summary><c>20091012T175030Z</c></summary>
    public static string AmzDate(long millis) =>
        At(millis).ToString("yyyyMMdd'T'HHmmss'Z'", CultureInfo.InvariantCulture);

    /// <summary>Milliseconds of a <c>20091012T175030Z</c> date.</summary>
    public static long? ParseAmzDate(string text)
    {
        ArgumentNullException.ThrowIfNull(text);
        if (text.Length != 16 || text[8] != 'T' || text[15] != 'Z')
        {
            return null;
        }
        int? Number(int from, int to) =>
            text.AsSpan(from, to - from) is var span && span.ToString().All(char.IsAsciiDigit)
                ? int.Parse(span, NumberStyles.None, CultureInfo.InvariantCulture)
                : null;
        if (Number(0, 4) is not { } year || Number(4, 6) is not { } month || Number(6, 8) is not { } day
            || Number(9, 11) is not { } hour || Number(11, 13) is not { } minute || Number(13, 15) is not { } second)
        {
            return null;
        }
        if (month is < 1 or > 12 || day is < 1 or > 31 || hour > 23 || minute > 59 || second > 60)
        {
            return null;
        }
        var days = DaysFromCivil(year, month, day);
        var seconds = (days * 86_400) + (hour * 3600) + (minute * 60) + second;
        return seconds < 0 ? null : seconds * 1000;
    }

    /// <summary>Milliseconds of a <c>2009-10-12T17:50:30.000Z</c> date.</summary>
    public static long? ParseIso8601(string text)
    {
        ArgumentNullException.ThrowIfNull(text);
        text = text.Trim();
        if (!text.EndsWith('Z'))
        {
            return null;
        }
        var body = text[..^1];
        long millis = 0;
        var dot = body.IndexOf('.', StringComparison.Ordinal);
        if (dot >= 0)
        {
            var fraction = body[(dot + 1)..].PadRight(3, '0')[..3];
            if (!fraction.All(char.IsAsciiDigit))
            {
                return null;
            }
            millis = long.Parse(fraction, CultureInfo.InvariantCulture);
            body = body[..dot];
        }
        var basic = new string(body.Where(c => c != '-' && c != ':').ToArray());
        return ParseAmzDate(basic + "Z") is { } parsed ? parsed + millis : null;
    }

    /// <summary>Milliseconds of an RFC 1123 date (<c>If-Modified-Since</c> and the like).</summary>
    public static long? ParseRfc1123(string text)
    {
        ArgumentNullException.ThrowIfNull(text);
        var fields = text.Split((char[]?)null, StringSplitOptions.RemoveEmptyEntries);
        if (fields.Length != 6)
        {
            return null;
        }
        if (!uint.TryParse(fields[1], NumberStyles.None, CultureInfo.InvariantCulture, out var day))
        {
            return null;
        }
        var month = Array.IndexOf(Months, fields[2]) + 1;
        if (month == 0 || !uint.TryParse(fields[3], NumberStyles.None, CultureInfo.InvariantCulture, out var year))
        {
            return null;
        }
        var clock = fields[4].Split(':');
        if (clock.Length != 3)
        {
            return null;
        }
        var numbers = new uint[3];
        for (var at = 0; at < 3; at++)
        {
            if (!uint.TryParse(clock[at], NumberStyles.None, CultureInfo.InvariantCulture, out numbers[at]))
            {
                return null;
            }
        }
        return ParseAmzDate(string.Create(
            CultureInfo.InvariantCulture,
            $"{year:D4}{month:D2}{day:D2}T{numbers[0]:D2}{numbers[1]:D2}{numbers[2]:D2}Z"));
    }

    private static long DaysFromCivil(long year, int month, int day)
    {
        year = month <= 2 ? year - 1 : year;
        var era = (long)Math.Floor(year / 400.0);
        var yoe = year - (era * 400);
        var doy = ((153 * (month > 2 ? month - 3 : month + 9)) + 2) / 5 + day - 1;
        var doe = (yoe * 365) + (yoe / 4) - (yoe / 100) + doy;
        return (era * 146_097) + doe - 719_468;
    }
}
