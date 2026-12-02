//! The dates of the S3 wire: ISO 8601 in XML, RFC 1123 in headers and the
//! basic `20130524T000000Z` form of Signature Version 4.

const DAYS: [&str; 7] = ["Thu", "Fri", "Sat", "Sun", "Mon", "Tue", "Wed"];
const MONTHS: [&str; 12] = [
    "Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec",
];

/// (year, month 1..=12, day 1..=31) of a count of days since 1970-01-01.
fn civil(days: i64) -> (i64, u32, u32) {
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = (doy - (153 * mp + 2) / 5 + 1) as u32;
    let month = if mp < 10 { mp + 3 } else { mp - 9 } as u32;
    let year = yoe + era * 400 + i64::from(month <= 2);
    (year, month, day)
}

/// Days since 1970-01-01 of a civil date.
fn days_from_civil(year: i64, month: u32, day: u32) -> i64 {
    let year = if month <= 2 { year - 1 } else { year };
    let era = year.div_euclid(400);
    let yoe = year.rem_euclid(400);
    let month = i64::from(month);
    let doy = (153 * (if month > 2 { month - 3 } else { month + 9 }) + 2) / 5 + i64::from(day) - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + doe - 719_468
}

struct Parts {
    year: i64,
    month: u32,
    day: u32,
    hour: u64,
    minute: u64,
    second: u64,
    millis: u64,
    weekday: usize,
}

fn parts(millis: u64) -> Parts {
    let seconds = millis / 1000;
    let days = (seconds / 86_400) as i64;
    let (year, month, day) = civil(days);
    Parts {
        year,
        month,
        day,
        hour: seconds % 86_400 / 3600,
        minute: seconds % 3600 / 60,
        second: seconds % 60,
        millis: millis % 1000,
        weekday: (days % 7) as usize,
    }
}

/// `2009-10-12T17:50:30.000Z`
pub fn iso8601(millis: u64) -> String {
    let p = parts(millis);
    format!(
        "{:04}-{:02}-{:02}T{:02}:{:02}:{:02}.{:03}Z",
        p.year, p.month, p.day, p.hour, p.minute, p.second, p.millis
    )
}

/// `Mon, 12 Oct 2009 17:50:30 GMT`
pub fn rfc1123(millis: u64) -> String {
    let p = parts(millis);
    format!(
        "{}, {:02} {} {:04} {:02}:{:02}:{:02} GMT",
        DAYS[p.weekday],
        p.day,
        MONTHS[p.month as usize - 1],
        p.year,
        p.hour,
        p.minute,
        p.second
    )
}

/// `20091012T175030Z`
pub fn amz_date(millis: u64) -> String {
    let p = parts(millis);
    format!(
        "{:04}{:02}{:02}T{:02}{:02}{:02}Z",
        p.year, p.month, p.day, p.hour, p.minute, p.second
    )
}

/// Milliseconds of a `20091012T175030Z` date.
pub fn parse_amz_date(text: &str) -> Option<u64> {
    let bytes = text.as_bytes();
    if bytes.len() != 16 || bytes[8] != b'T' || bytes[15] != b'Z' {
        return None;
    }
    let number = |from: usize, to: usize| text.get(from..to)?.parse::<u32>().ok();
    let (year, month, day) = (number(0, 4)?, number(4, 6)?, number(6, 8)?);
    let (hour, minute, second) = (number(9, 11)?, number(11, 13)?, number(13, 15)?);
    if !(1..=12).contains(&month)
        || !(1..=31).contains(&day)
        || hour > 23
        || minute > 59
        || second > 60
    {
        return None;
    }
    let days = days_from_civil(i64::from(year), month, day);
    let seconds = days * 86_400 + i64::from(hour * 3600 + minute * 60 + second);
    u64::try_from(seconds).ok().map(|seconds| seconds * 1000)
}

/// Milliseconds of a `2009-10-12T17:50:30.000Z` date.
pub fn parse_iso8601(text: &str) -> Option<u64> {
    let text = text.trim();
    let (clock, millis) = match text.strip_suffix('Z')?.split_once('.') {
        Some((clock, fraction)) => (
            clock,
            format!("{fraction:0<3}").get(..3)?.parse::<u64>().ok()?,
        ),
        None => (text.strip_suffix('Z')?, 0),
    };
    let basic: String = clock.chars().filter(|c| *c != '-' && *c != ':').collect();
    Some(parse_amz_date(&format!("{basic}Z"))? + millis)
}

/// Milliseconds of an RFC 1123 date (`If-Modified-Since` and the like).
pub fn parse_rfc1123(text: &str) -> Option<u64> {
    let fields: Vec<&str> = text.split_whitespace().collect();
    if fields.len() != 6 {
        return None;
    }
    let day: u32 = fields[1].parse().ok()?;
    let month = MONTHS.iter().position(|name| *name == fields[2])? as u32 + 1;
    let year: u32 = fields[3].parse().ok()?;
    let clock: Vec<u32> = fields[4]
        .split(':')
        .map(|value| value.parse().ok())
        .collect::<Option<Vec<u32>>>()?;
    if clock.len() != 3 {
        return None;
    }
    parse_amz_date(&format!(
        "{year:04}{month:02}{day:02}T{:02}{:02}{:02}Z",
        clock[0], clock[1], clock[2]
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn formats_and_parses_dates() {
        let millis = 1_255_369_830_123;
        assert_eq!(iso8601(millis), "2009-10-12T17:50:30.123Z");
        assert_eq!(rfc1123(millis), "Mon, 12 Oct 2009 17:50:30 GMT");
        assert_eq!(amz_date(millis), "20091012T175030Z");
        assert_eq!(parse_amz_date("20091012T175030Z"), Some(millis - 123));
        assert_eq!(
            parse_rfc1123("Mon, 12 Oct 2009 17:50:30 GMT"),
            Some(millis - 123)
        );
        assert_eq!(iso8601(951_782_400_000), "2000-02-29T00:00:00.000Z");
        assert_eq!(parse_amz_date("20000229T000000Z"), Some(951_782_400_000));
        assert_eq!(parse_amz_date("2009101xT175030Z"), None);
        assert_eq!(parse_amz_date("20091312T175030Z"), None);
        assert_eq!(parse_amz_date("short"), None);
        assert_eq!(parse_rfc1123("Mon, 12 Foo 2009 17:50:30 GMT"), None);
        assert_eq!(parse_rfc1123("Mon, 12 Oct 2009 17:50 GMT"), None);
        assert_eq!(parse_rfc1123("nonsense"), None);
        assert_eq!(parse_iso8601("2009-10-12T17:50:30.123Z"), Some(millis));
        assert_eq!(parse_iso8601("2009-10-12T17:50:30Z"), Some(millis - 123));
        assert_eq!(parse_iso8601("2009-10-12"), None);
    }
}
