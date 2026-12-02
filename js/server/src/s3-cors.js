// Bucket CORS (issue #216, features-spec.md section 4.2): the
// `CORSConfiguration` document, preflight (`OPTIONS`) answers and the
// headers of actual requests.

import { trimRust } from './graphql-json.js';
import { S3Error } from './s3-store.js';
import { malformed } from './s3-xml.js';

const METHODS = ['GET', 'PUT', 'POST', 'DELETE', 'HEAD'];
const MAX_RULES = 100;

const invalidRequest = (message) => new S3Error('InvalidRequest', 400, message);

/** The `403 AccessForbidden` of a preflight no rule allows. */
export const corsForbidden = () =>
  new S3Error(
    'AccessForbidden',
    403,
    "CORSResponse: This CORS request is not allowed. This is usually because the evaluation of Origin, request method / Access-Control-Request-Method or Access-Control-Request-Headers are not whitelisted by the resource's CORS spec.",
  );

const asciiLower = (text) => text.replace(/[A-Z]/g, (letter) => letter.toLowerCase());

/** Whether `text` matches `pattern`, which holds at most one `*`. */
export function wildcardMatch(pattern, text) {
  const star = pattern.indexOf('*');
  if (star < 0) return pattern === text;
  const head = pattern.slice(0, star);
  const tail = pattern.slice(star + 1);
  return text.length >= head.length + tail.length && text.startsWith(head) && text.endsWith(tail);
}

function oneWildcard(kind, values) {
  for (const value of values) {
    if (value.indexOf('*') !== value.lastIndexOf('*')) {
      throw invalidRequest(`${kind} "${value}" can not have more than one wildcard.`);
    }
  }
  return values;
}

const texts = (rule, name) => rule.all(name).map((child) => trimRust(child.text));

function parseRule(rule) {
  if (rule.name !== 'CORSRule') throw malformed();
  const methods = texts(rule, 'AllowedMethod');
  const origins = oneWildcard('AllowedOrigin', texts(rule, 'AllowedOrigin'));
  if (methods.length === 0 || origins.length === 0) throw malformed();
  const unsupported = methods.find((method) => !METHODS.includes(method));
  if (unsupported !== undefined) {
    throw invalidRequest(
      `Found unsupported HTTP method in CORS config. Unsupported method is ${unsupported}`,
    );
  }
  const maxAge = rule.textOf('MaxAgeSeconds');
  if (maxAge !== null && !/^[0-9]+$/.test(trimRust(maxAge))) throw malformed();
  return {
    methods,
    origins,
    headers: oneWildcard('AllowedHeader', texts(rule, 'AllowedHeader')).map(asciiLower),
    expose: texts(rule, 'ExposeHeader'),
    maxAge: maxAge === null ? null : trimRust(maxAge),
  };
}

/** The rules of a `CORSConfiguration` document, checked. */
export function parseCors(root) {
  if (root.name !== 'CORSConfiguration') throw malformed();
  if (root.children.length === 0 || root.children.length > MAX_RULES) throw malformed();
  return root.children.map(parseRule);
}

/** The pattern of `rule` that `origin` matches, or `null`. */
const originMatch = (rule, origin) =>
  rule.origins.find((pattern) => wildcardMatch(pattern, origin)) ?? null;

/** The headers a matched rule answers with, but `Access-Control-Allow-Headers`. */
function ruleHeaders(rule, pattern, origin) {
  const headers = [
    ['Access-Control-Allow-Origin', pattern === '*' ? '*' : origin],
    ['Access-Control-Allow-Methods', rule.methods.join(', ')],
  ];
  if (rule.expose.length > 0) {
    headers.push(['Access-Control-Expose-Headers', rule.expose.join(', ')]);
  }
  if (rule.maxAge !== null) headers.push(['Access-Control-Max-Age', rule.maxAge]);
  if (pattern !== '*') headers.push(['Access-Control-Allow-Credentials', 'true']);
  headers.push(['Vary', 'Origin, Access-Control-Request-Headers, Access-Control-Request-Method']);
  return headers;
}

/**
 * The headers of a preflight that `rules` allow: `origin`, `method`
 * (`Access-Control-Request-Method`) and `requested`
 * (`Access-Control-Request-Headers`, or `null`); `AccessForbidden` otherwise.
 */
export function preflight(rules, origin, method, requested) {
  const names = (requested ?? '')
    .split(',')
    .map((name) => trimRust(name))
    .filter((name) => name !== '');
  for (const rule of rules ?? []) {
    const pattern = originMatch(rule, origin);
    if (pattern === null || !rule.methods.includes(method)) continue;
    const covered = names.every((name) =>
      rule.headers.some((allowed) => wildcardMatch(allowed, asciiLower(name))),
    );
    if (!covered) continue;
    const headers = ruleHeaders(rule, pattern, origin);
    if (names.length > 0) headers.splice(2, 0, ['Access-Control-Allow-Headers', names.join(', ')]);
    return headers;
  }
  throw corsForbidden();
}

/** The CORS headers of an actual request from `origin` with `method`: none when no rule matches. */
export function actualHeaders(rules, origin, method) {
  for (const rule of rules) {
    const pattern = originMatch(rule, origin);
    if (pattern !== null && rule.methods.includes(method)) {
      return ruleHeaders(rule, pattern, origin);
    }
  }
  return [];
}
