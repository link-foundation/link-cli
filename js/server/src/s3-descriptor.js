// Descriptors: the metadata of an object, a part or an upload as one string,
// the name of a link, so equal metadata is one link. Port of
// rust/src/object_storage/descriptor.rs.
//
// A descriptor is `field=value` pairs joined by `&`, sorted, each side
// percent-encoded as in URIs: `etag=9a0364b9...&size=11&type=text%2Fplain`.

import { parseU64 } from './graphql-json.js';
import { compareText, S3Error } from './s3-store.js';

const strict = new TextDecoder('utf-8', { fatal: true });

const UNRESERVED = /^[A-Za-z0-9\-_.~]$/;

/**
 * Percent-encodes everything but the unreserved characters of RFC 3986, and
 * `/` too when `keepSlash`: the encoding of Signature Version 4.
 */
export function percentEncode(text, keepSlash) {
  let out = '';
  for (const byte of Buffer.from(text, 'utf8')) {
    const character = String.fromCharCode(byte);
    if (UNRESERVED.test(character) || (keepSlash && byte === 0x2f)) out += character;
    else out += `%${byte.toString(16).toUpperCase().padStart(2, '0')}`;
  }
  return out;
}

/** `u8::from_str_radix(pair, 16)`: a sign may lead, as Rust allows. */
function hexByte(pair) {
  const digits = pair.startsWith('+') ? pair.slice(1) : pair;
  return pair.length === 2 && /^[0-9a-fA-F]+$/.test(digits) ? parseInt(digits, 16) : null;
}

/** Decodes `%XX` escapes, and `+` as a space when `plusIsSpace`. */
export function percentDecode(text, plusIsSpace) {
  const bytes = Buffer.from(text, 'utf8');
  const out = [];
  for (let at = 0; at < bytes.length;) {
    const byte = bytes[at];
    if (byte === 0x25) {
      const value = hexByte(bytes.subarray(at + 1, at + 3).toString('latin1'));
      if (value === null) throw S3Error.invalidArgument('Bad percent-encoding.');
      out.push(value);
      at += 3;
    } else {
      out.push(byte === 0x2b && plusIsSpace ? 0x20 : byte);
      at += 1;
    }
  }
  try {
    return strict.decode(Buffer.from(out));
  } catch {
    throw S3Error.invalidArgument('Not UTF-8.');
  }
}

/** An ordered set of fields. */
export class Descriptor {
  #fields = [];

  /** Where `field` is, or where it would go (`-1 - at`). */
  #find(field) {
    let low = 0;
    let high = this.#fields.length;
    while (low < high) {
      const middle = (low + high) >> 1;
      const order = compareText(this.#fields[middle][0], field);
      if (order === 0) return middle;
      if (order < 0) low = middle + 1;
      else high = middle;
    }
    return -1 - low;
  }

  with(field, value) {
    this.set(field, value);
    return this;
  }

  set(field, value) {
    const at = this.#find(field);
    if (at >= 0) this.#fields[at][1] = String(value);
    else this.#fields.splice(-1 - at, 0, [field, String(value)]);
  }

  /** The value of `field`, or `null`. */
  get(field) {
    const at = this.#find(field);
    return at >= 0 ? this.#fields[at][1] : null;
  }

  /** The value of `field` as a number, 0 when it is missing or not one. */
  number(field) {
    const value = this.get(field);
    return Number((value === null ? null : parseU64(value)) ?? 0n);
  }

  fields() {
    return this.#fields;
  }

  encode() {
    return this.#fields
      .map(([name, value]) => `${percentEncode(name, false)}=${percentEncode(value, false)}`)
      .join('&');
  }

  static decode(text) {
    const descriptor = new Descriptor();
    for (const pair of text.split('&')) {
      if (pair === '') continue;
      const equals = pair.indexOf('=');
      const name = equals < 0 ? pair : pair.slice(0, equals);
      const value = equals < 0 ? '' : pair.slice(equals + 1);
      descriptor.set(percentDecode(name, false), percentDecode(value, false));
    }
    return descriptor;
  }

  /** Adds the metadata of `meta` as `type`, `meta.<name>` and `header.<name>` fields. */
  withMeta(meta) {
    if (meta.contentType != null) this.set('type', meta.contentType);
    for (const [name, value] of meta.user) this.set(`meta.${name}`, value);
    for (const [name, value] of meta.headers) this.set(`header.${name}`, value);
    return this;
  }

  meta() {
    const meta = { contentType: this.get('type'), user: [], headers: [] };
    for (const [name, value] of this.#fields) {
      if (name.startsWith('meta.')) meta.user.push([name.slice(5), value]);
      else if (name.startsWith('header.')) meta.headers.push([name.slice(7), value]);
    }
    return meta;
  }

  withParts(parts) {
    this.set('parts', parts.map((part) => `${part.blob}:${part.size}`).join(','));
    return this;
  }

  parts() {
    const parts = [];
    for (const part of (this.get('parts') ?? '').split(',')) {
      const colon = part.indexOf(':');
      const size = colon < 0 ? null : parseU64(part.slice(colon + 1));
      if (size !== null) parts.push({ blob: part.slice(0, colon), size: Number(size) });
    }
    return parts;
  }

  /** The descriptor of an object version. */
  static ofObject(info) {
    return new Descriptor()
      .with('kind', 'object')
      .with('size', info.size)
      .with('etag', info.etag)
      .with('modified', info.lastModified)
      .withMeta(info.meta)
      .withParts(info.parts);
  }

  toObject(key) {
    return {
      key,
      size: this.number('size'),
      etag: this.get('etag') ?? '',
      lastModified: this.number('modified'),
      meta: this.meta(),
      parts: this.parts(),
    };
  }
}
