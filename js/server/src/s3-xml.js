// The little XML S3 speaks: escaping for responses and a small element tree
// parser for request bodies (`CompleteMultipartUpload`, `Delete`) and for the
// responses `S3ClientStore` reads. Port of rust/src/object_storage/xml.rs.

import { trimRust } from './graphql-json.js';
import { S3Error } from './s3-store.js';

const ESCAPES = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&apos;',
  '\r': '&#13;',
};

/** Escapes text for an XML element or attribute. */
export const escape = (text) => text.replace(/[&<>"'\r]/g, (character) => ESCAPES[character]);

/** `<name>escaped text</name>`. */
export const element = (name, text) => `<${name}>${escape(text)}</${name}>`;

export const DECLARATION = '<?xml version="1.0" encoding="UTF-8"?>\n';
export const NAMESPACE = 'http://s3.amazonaws.com/doc/2006-03-01/';

/** An XML document builder for responses. */
export class Writer {
  #text;
  #open = [];

  /** A document whose root element carries the S3 namespace. */
  constructor(root) {
    this.#text = `${DECLARATION}<${root} xmlns="${NAMESPACE}">`;
    this.#open.push(root);
  }

  start(name) {
    this.#text += `<${name}>`;
    this.#open.push(name);
    return this;
  }

  end() {
    const name = this.#open.pop();
    if (name !== undefined) this.#text += `</${name}>`;
    return this;
  }

  leaf(name, text) {
    this.#text += element(name, String(text));
    return this;
  }

  /** Appends already-escaped markup. */
  raw(markup) {
    this.#text += markup;
    return this;
  }

  finish() {
    while (this.#open.length > 0) this.end();
    return this.#text;
  }
}

/** A parsed element: its local name (no namespace prefix), its children and its text. */
export class Element {
  constructor(name = '') {
    this.name = name;
    this.children = [];
    this.text = '';
  }

  child(name) {
    return this.children.find((child) => child.name === name) ?? null;
  }

  all(name) {
    return this.children.filter((child) => child.name === name);
  }

  /** The text of the first child named `name`, or `null`. */
  textOf(name) {
    return this.child(name)?.text ?? null;
  }
}

/** The `400 MalformedXML` of a body that does not parse or has the wrong shape. */
export const malformed = () =>
  new S3Error(
    'MalformedXML',
    400,
    'The XML you provided was not well-formed or did not validate against our published schema.',
  );

const NAMED = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };

/** `char::from_u32` of a parsed code, or `null`. */
function character(code) {
  if (code === null || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) return null;
  return String.fromCodePoint(code);
}

/** `u32::from_str_radix(text, radix)`, or `null`. */
function parseRadix(text, radix) {
  const digits = text.startsWith('+') ? text.slice(1) : text;
  const pattern = radix === 16 ? /^[0-9a-fA-F]+$/ : /^[0-9]+$/;
  if (!pattern.test(digits)) return null;
  const value = parseInt(digits, radix);
  return value > 0xffffffff ? null : value;
}

function entityCharacter(entity) {
  if (Object.hasOwn(NAMED, entity)) return NAMED[entity];
  let code = null;
  if (entity.startsWith('#x')) code = parseRadix(entity.slice(2), 16);
  else if (entity.startsWith('#')) code = parseRadix(entity.slice(1), 10);
  const found = character(code);
  if (found === null) throw malformed();
  return found;
}

function unescape(text) {
  let result = '';
  let rest = text;
  for (let at = rest.indexOf('&'); at >= 0; at = rest.indexOf('&')) {
    result += rest.slice(0, at);
    const end = rest.indexOf(';', at);
    if (end < 0) throw malformed();
    result += entityCharacter(rest.slice(at + 1, end));
    rest = rest.slice(end + 1);
  }
  return result + rest;
}

function localName(tag) {
  const name = trimRust(tag).split(/\p{White_Space}+/u)[0];
  return name.slice(name.lastIndexOf(':') + 1);
}

/**
 * Parses a document into its root element. Declarations, comments and
 * processing instructions are skipped; attributes are ignored, as S3 bodies
 * carry their data in elements.
 */
export function parse(document) {
  const stack = [new Element()];
  const top = () => stack[stack.length - 1];
  let rest = document;
  for (let at = rest.indexOf('<'); at >= 0; at = rest.indexOf('<')) {
    top().text += unescape(rest.slice(0, at));
    rest = rest.slice(at);
    if (rest.startsWith('<![CDATA[')) {
      const end = rest.indexOf(']]>', 9);
      if (end < 0) throw malformed();
      top().text += rest.slice(9, end);
      rest = rest.slice(end + 3);
      continue;
    }
    if (rest.startsWith('<!--')) {
      const end = rest.indexOf('-->');
      if (end < 0) throw malformed();
      rest = rest.slice(end + 3);
      continue;
    }
    const end = rest.indexOf('>');
    if (end < 0) throw malformed();
    const tag = rest.slice(1, end);
    rest = rest.slice(end + 1);
    if (tag.startsWith('?') || tag.startsWith('!')) continue;
    if (tag.startsWith('/')) {
      const closed = stack.pop();
      if (closed.name !== localName(tag.slice(1)) || stack.length === 0) throw malformed();
      top().children.push(closed);
    } else if (tag.endsWith('/')) {
      top().children.push(new Element(localName(tag.slice(0, -1))));
    } else {
      stack.push(new Element(localName(tag)));
    }
    if (stack.length > 64) throw malformed();
  }
  if (stack.length !== 1 || trimRust(rest) !== '') throw malformed();
  const root = stack[0];
  if (root.children.length !== 1) throw malformed();
  return root.children[0];
}

const strict = new TextDecoder('utf-8', { fatal: true });

/** Parses a request body (UTF-8 bytes) into its root element. */
export function parseBody(bytes) {
  let text;
  try {
    text = strict.decode(bytes);
  } catch {
    throw new S3Error('MalformedXML', 400, 'The XML you provided was not well-formed.');
  }
  return parse(text);
}

/** The XML body of an error response. */
export function errorBody(error, resource, requestId) {
  return (
    `${DECLARATION}<Error><Code>${escape(error.code)}</Code><Message>${escape(error.message)}` +
    `</Message><Resource>${escape(resource)}</Resource><RequestId>${escape(requestId)}</RequestId></Error>`
  );
}
