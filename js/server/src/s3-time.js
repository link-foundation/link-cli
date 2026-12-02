// The dates of the S3 wire: ISO 8601 in XML, RFC 1123 in headers and the
// basic `20130524T000000Z` form of Signature Version 4. Port of
// rust/src/object_storage/time.rs.

import { parseU32 } from './link.js';
import { trimRust } from './graphql-json.js';

const DAYS = ['Thu', 'Fri', 'Sat', 'Sun', 'Mon', 'Tue', 'Wed'];
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

const pad = (value, width) => String(value).padStart(width, '0');

/** `[year, month 1..=12, day 1..=31]` of a count of days since 1970-01-01. */
function civil(days) {
  const z = days + 719468;
  const era = Math.floor(z / 146097);
  const doe = z - era * 146097;
  const yoe = Math.floor(
    (doe - Math.floor(doe / 1460) + Math.floor(doe / 36524) - Math.floor(doe / 146096)) / 365,
  );
  const doy = doe - (365 * yoe + Math.floor(yoe / 4) - Math.floor(yoe / 100));
  const mp = Math.floor((5 * doy + 2) / 153);
  const day = doy - Math.floor((153 * mp + 2) / 5) + 1;
  const month = mp < 10 ? mp + 3 : mp - 9;
  return [yoe + era * 400 + (month <= 2 ? 1 : 0), month, day];
}

/** Days since 1970-01-01 of a civil date. */
function daysFromCivil(civilYear, month, day) {
  const year = month <= 2 ? civilYear - 1 : civilYear;
  const era = Math.floor(year / 400);
  const yoe = year - era * 400;
  const doy = Math.floor((153 * (month > 2 ? month - 3 : month + 9) + 2) / 5) + day - 1;
  const doe = yoe * 365 + Math.floor(yoe / 4) - Math.floor(yoe / 100) + doy;
  return era * 146097 + doe - 719468;
}

function parts(millis) {
  const seconds = Math.floor(millis / 1000);
  const days = Math.floor(seconds / 86400);
  const [year, month, day] = civil(days);
  return {
    year,
    month,
    day,
    hour: Math.floor((seconds % 86400) / 3600),
    minute: Math.floor((seconds % 3600) / 60),
    second: seconds % 60,
    millis: millis % 1000,
    weekday: days % 7,
  };
}

const clock = (p, separator) =>
  `${pad(p.hour, 2)}${separator}${pad(p.minute, 2)}${separator}${pad(p.second, 2)}`;

/** `2009-10-12T17:50:30.000Z` */
export function iso8601(millis) {
  const p = parts(millis);
  return `${pad(p.year, 4)}-${pad(p.month, 2)}-${pad(p.day, 2)}T${clock(p, ':')}.${pad(p.millis, 3)}Z`;
}

/** `Mon, 12 Oct 2009 17:50:30 GMT` */
export function rfc1123(millis) {
  const p = parts(millis);
  return `${DAYS[p.weekday]}, ${pad(p.day, 2)} ${MONTHS[p.month - 1]} ${pad(p.year, 4)} ${clock(p, ':')} GMT`;
}

/** `20091012T175030Z` */
export function amzDate(millis) {
  const p = parts(millis);
  return `${pad(p.year, 4)}${pad(p.month, 2)}${pad(p.day, 2)}T${clock(p, '')}Z`;
}

/** Milliseconds of a `20091012T175030Z` date, or `null`. */
export function parseAmzDate(text) {
  // Rust counts bytes; a character beyond ASCII never makes a digit.
  if (!/^[^\u0080-\uffff]{8}T[^\u0080-\uffff]{6}Z$/.test(text)) return null;
  const numbers = [
    [0, 4],
    [4, 6],
    [6, 8],
    [9, 11],
    [11, 13],
    [13, 15],
  ].map(([from, to]) => parseU32(text.slice(from, to)));
  if (numbers.includes(null)) return null;
  const [year, month, day, hour, minute, second] = numbers;
  if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59 || second > 60) {
    return null;
  }
  const seconds = daysFromCivil(year, month, day) * 86400 + hour * 3600 + minute * 60 + second;
  return seconds < 0 ? null : seconds * 1000;
}

/** Milliseconds of a `2009-10-12T17:50:30.000Z` date, or `null`. */
export function parseIso8601(input) {
  const text = trimRust(input);
  if (!text.endsWith('Z')) return null;
  const body = text.slice(0, -1);
  const dot = body.indexOf('.');
  let millis = 0;
  let time = body;
  if (dot >= 0) {
    time = body.slice(0, dot);
    const fraction = [...body.slice(dot + 1).padEnd(3, '0')].slice(0, 3).join('');
    millis = /^\+?[0-9]+$/.test(fraction) ? Number(fraction.replace('+', '')) : null;
    if (millis === null) return null;
  }
  const basic = time.replace(/[-:]/g, '');
  const seconds = parseAmzDate(`${basic}Z`);
  return seconds === null ? null : seconds + millis;
}

/** Milliseconds of an RFC 1123 date (`If-Modified-Since` and the like), or `null`. */
export function parseRfc1123(text) {
  const fields = trimRust(text).split(/\p{White_Space}+/u);
  if (fields.length !== 6) return null;
  const day = parseU32(fields[1]);
  const month = MONTHS.indexOf(fields[2]) + 1;
  const year = parseU32(fields[3]);
  const time = fields[4].split(':').map(parseU32);
  if (day === null || month === 0 || year === null || time.includes(null) || time.length !== 3) {
    return null;
  }
  return parseAmzDate(
    `${pad(year, 4)}${pad(month, 2)}${pad(day, 2)}T${pad(time[0], 2)}${pad(time[1], 2)}${pad(time[2], 2)}Z`,
  );
}
