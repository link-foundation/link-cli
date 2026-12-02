// Bucket policies (issue #216, features-spec.md section 4.1): the policy
// document, checked when it is put, the action and resource of every
// request, and the decision for a request context.

import { isIPv4, isIPv6 } from 'node:net';

import { S3Error } from './s3-store.js';

/** The largest policy document, in bytes. */
export const MAX_POLICY = 20 * 1024;

const OPERATORS = [
  'StringEquals',
  'StringNotEquals',
  'StringLike',
  'StringNotLike',
  'Bool',
  'IpAddress',
  'NotIpAddress',
];
const KEYS = ['aws:securetransport', 'aws:sourceip', 's3:prefix', 'aws:username'];
const ELEMENTS = [
  'Sid',
  'Effect',
  'Principal',
  'Action',
  'NotAction',
  'Resource',
  'NotResource',
  'Condition',
];
const ARN = 'arn:aws:s3:::';

const asciiLower = (text) => text.replace(/[A-Z]/g, (letter) => letter.toLowerCase());

const malformedPolicy = (message) => new S3Error('MalformedPolicy', 400, message);

/** The `403 AccessDenied` of a request the policy (or anonymity) refuses. */
export const accessDenied = () => new S3Error('AccessDenied', 403, 'Access Denied');

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

/**
 * Whether `text` matches `pattern`, where `*` stands for any run of
 * characters and `?` for one; linear backtracking on the last `*`.
 */
export function globMatch(pattern, text) {
  let at = 0;
  let from = 0;
  let star = -1;
  let resume = 0;
  while (at < text.length) {
    if (from < pattern.length && (pattern[from] === '?' || pattern[from] === text[at])) {
      at += 1;
      from += 1;
    } else if (from < pattern.length && pattern[from] === '*') {
      star = from;
      resume = at;
      from += 1;
    } else if (star >= 0) {
      from = star + 1;
      resume += 1;
      at = resume;
    } else {
      return false;
    }
  }
  while (from < pattern.length && pattern[from] === '*') from += 1;
  return from === pattern.length;
}

/** An IP address as `{ bits, width }`; an IPv4-mapped IPv6 address as IPv4; `null` when invalid. */
export function parseIp(text) {
  if (isIPv4(text)) {
    const bits = text.split('.').reduce((sum, octet) => (sum << 8n) | BigInt(octet), 0n);
    return { bits, width: 32 };
  }
  const address = text.split('%')[0];
  if (!isIPv6(address)) return null;
  let groups = address;
  const dotted = /:(\d+\.\d+\.\d+\.\d+)$/.exec(groups);
  if (dotted !== null) {
    const { bits } = parseIp(dotted[1]);
    const high = (bits >> 16n).toString(16);
    const low = (bits & 0xffffn).toString(16);
    groups = `${groups.slice(0, dotted.index)}:${high}:${low}`;
  }
  const [head, tail = null] = groups.split('::');
  const part = (text) => (text === '' ? [] : text.split(':'));
  const left = part(head);
  const right = tail === null ? [] : part(tail);
  const fill = Array(8 - left.length - right.length).fill('0');
  const bits = [...left, ...fill, ...right].reduce(
    (sum, group) => (sum << 16n) | BigInt(`0x${group}`),
    0n,
  );
  if (bits >> 32n === 0xffffn) return { bits: bits & 0xffffffffn, width: 32 };
  return { bits, width: 128 };
}

/** A CIDR block (`1.2.3.0/24`, `::1/128`, or an address alone) as `{ bits, width, length }`. */
export function parseCidr(text) {
  const slash = text.indexOf('/');
  const ip = parseIp(slash < 0 ? text : text.slice(0, slash));
  if (ip === null) return null;
  if (slash < 0) return { ...ip, length: ip.width };
  const digits = text.slice(slash + 1);
  const length = /^[0-9]{1,3}$/.test(digits) ? Number(digits) : Number.NaN;
  if (!(length <= ip.width)) return null;
  return { ...ip, length };
}

/** Whether the address `ip` (text) is inside `block`. */
export function cidrContains(block, ip) {
  const address = parseIp(ip);
  if (address === null || address.width !== block.width) return false;
  const shift = BigInt(block.width - block.length);
  return address.bits >> shift === block.bits >> shift;
}

function strings(value, element) {
  const items = Array.isArray(value) ? value : [value];
  if (items.length === 0 || items.some((item) => typeof item !== 'string')) {
    throw malformedPolicy(`${element} must be a string or an array of strings`);
  }
  return items;
}

function principals(principal) {
  if (principal === '*') return ['*'];
  if (isObject(principal) && Object.keys(principal).join() === 'AWS') {
    return strings(principal.AWS, 'Principal');
  }
  throw malformedPolicy('Invalid principal in policy');
}

function conditionValues(operator, key, value) {
  const items = (Array.isArray(value) ? value : [value]).map((item) =>
    typeof item === 'boolean' || typeof item === 'number' ? String(item) : item,
  );
  const texts = strings(items, `Condition ${operator} ${key}`);
  if (!operator.endsWith('IpAddress')) return texts;
  return texts.map((text) => {
    const block = parseCidr(text);
    if (block === null) throw malformedPolicy(`Invalid IP address or CIDR block: ${text}`);
    return block;
  });
}

function conditions(condition) {
  if (!isObject(condition)) throw malformedPolicy('Condition must be an object');
  return Object.entries(condition).map(([operator, block]) => {
    if (!OPERATORS.includes(operator)) {
      throw malformedPolicy(`Unsupported condition operator: ${operator}`);
    }
    if (!isObject(block)) throw malformedPolicy(`Condition ${operator} must be an object`);
    const tests = Object.entries(block).map(([key, value]) => {
      const name = asciiLower(key);
      if (!KEYS.includes(name)) throw malformedPolicy(`Unsupported condition key: ${key}`);
      return { key: name, values: conditionValues(operator, key, value) };
    });
    return { operator, tests };
  });
}

function actions(value, element) {
  return strings(value, element).map((action) => {
    if (action !== '*' && !asciiLower(action).startsWith('s3:')) {
      throw malformedPolicy(`Policy has an invalid action: ${action}`);
    }
    return asciiLower(action);
  });
}

function resources(value, element, bucket) {
  return strings(value, element).map((resource) => {
    const rest = resource.startsWith(ARN) ? resource.slice(ARN.length) : null;
    const slash = rest === null ? -1 : rest.indexOf('/');
    const name = slash < 0 ? rest : rest.slice(0, slash);
    if (name === null || !globMatch(name, bucket)) {
      throw malformedPolicy(`Policy has an invalid resource: ${resource}`);
    }
    return resource;
  });
}

/** Exactly one of `name` and `Notname`: `[negated, value]`. */
function either(statement, name) {
  const has = Object.hasOwn(statement, name);
  if (has === Object.hasOwn(statement, `Not${name}`)) {
    throw malformedPolicy(`A statement needs exactly one of ${name} and Not${name}`);
  }
  return has ? [false, statement[name]] : [true, statement[`Not${name}`]];
}

function statementOf(statement, bucket) {
  if (!isObject(statement)) throw malformedPolicy('A statement must be an object');
  const unknown = Object.keys(statement).find((name) => !ELEMENTS.includes(name));
  if (unknown !== undefined) throw malformedPolicy(`Unsupported policy element: ${unknown}`);
  if (statement.Effect !== 'Allow' && statement.Effect !== 'Deny') {
    throw malformedPolicy(`Invalid effect: ${statement.Effect}`);
  }
  if (!Object.hasOwn(statement, 'Principal')) throw malformedPolicy('Missing Principal');
  const [notAction, action] = either(statement, 'Action');
  const [notResource, resource] = either(statement, 'Resource');
  return {
    deny: statement.Effect === 'Deny',
    principals: principals(statement.Principal),
    notAction,
    actions: actions(action, notAction ? 'NotAction' : 'Action'),
    notResource,
    resources: resources(resource, notResource ? 'NotResource' : 'Resource', bucket),
    conditions: Object.hasOwn(statement, 'Condition') ? conditions(statement.Condition) : [],
  };
}

/** The statements of a policy document (bytes) for `bucket`; `MalformedPolicy` when it is wrong. */
export function parsePolicy(bytes, bucket) {
  if (bytes.length > MAX_POLICY) {
    throw malformedPolicy('Policy exceeds the maximum allowed document size.');
  }
  let document;
  try {
    document = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch {
    throw malformedPolicy("Policies must be valid JSON and the first byte must be '{'");
  }
  if (!isObject(document)) throw malformedPolicy('A policy must be a JSON object');
  const unknown = Object.keys(document).find(
    (name) => !['Version', 'Id', 'Statement'].includes(name),
  );
  if (unknown !== undefined) throw malformedPolicy(`Unsupported policy element: ${unknown}`);
  if (!Object.hasOwn(document, 'Statement')) throw malformedPolicy('Missing Statement');
  const list = Array.isArray(document.Statement) ? document.Statement : [document.Statement];
  return list.map((statement) => statementOf(statement, bucket));
}

/** Whether a statement's principals name the requester. */
function principalMatches(names, context) {
  return names.some((name) => {
    if (name === '*') return true;
    if (context.anonymous || context.accessKey === null) return false;
    return (
      name.slice(Math.max(name.lastIndexOf('/'), name.lastIndexOf(':')) + 1) === context.accessKey
    );
  });
}

/** The value of a condition key for a request, or `null` when it has none. */
function contextValue(key, context, check) {
  if (key === 'aws:securetransport') return String(context.secure);
  if (key === 'aws:sourceip') return context.sourceIp;
  if (key === 's3:prefix') return check.prefix ?? null;
  return context.anonymous ? null : context.accessKey;
}

function testHolds(operator, values, value) {
  const negated = operator.includes('Not');
  if (value === null) return negated;
  let found;
  if (operator.endsWith('IpAddress')) found = values.some((block) => cidrContains(block, value));
  else if (operator === 'Bool')
    found = values.some((text) => asciiLower(text) === asciiLower(value));
  else if (operator.endsWith('Like')) found = values.some((pattern) => globMatch(pattern, value));
  else found = values.includes(value);
  return negated ? !found : found;
}

function conditionsHold(list, context, check) {
  return list.every(({ operator, tests }) =>
    tests.every(({ key, values }) =>
      testHolds(operator, values, contextValue(key, context, check)),
    ),
  );
}

/**
 * What the statements say about `check` (`{ action, resource, prefix }`)
 * for a request `context`: `'deny'`, `'allow'` or `null` (nothing matched).
 */
export function evaluate(statements, check, context) {
  const action = asciiLower(check.action);
  let allowed = false;
  for (const statement of statements) {
    const acts = statement.actions.some((pattern) => globMatch(pattern, action));
    const names = statement.resources.some((pattern) => globMatch(pattern, check.resource));
    if (
      !principalMatches(statement.principals, context) ||
      acts === statement.notAction ||
      names === statement.notResource ||
      !conditionsHold(statement.conditions, context, check)
    ) {
      continue;
    }
    if (statement.deny) return 'deny';
    allowed = true;
  }
  return allowed ? 'allow' : null;
}

const BUCKET_CONFIGS = {
  versioning: ['s3:GetBucketVersioning', 's3:PutBucketVersioning'],
  cors: ['s3:GetBucketCORS', 's3:PutBucketCORS'],
  lifecycle: ['s3:GetLifecycleConfiguration', 's3:PutLifecycleConfiguration'],
  tagging: ['s3:GetBucketTagging', 's3:PutBucketTagging'],
  acl: ['s3:GetBucketAcl', 's3:PutBucketAcl'],
};

function bucketAction(request) {
  const { method } = request;
  const config = Object.keys(BUCKET_CONFIGS).find((name) => request.hasQuery(name));
  if (config !== undefined) return BUCKET_CONFIGS[config][method === 'GET' ? 0 : 1];
  if (method === 'PUT' && request.query.length === 0) return 's3:CreateBucket';
  if (method === 'DELETE' && request.query.length === 0) return 's3:DeleteBucket';
  if (method === 'HEAD') return 's3:ListBucket';
  if (method !== 'GET') return null;
  if (request.hasQuery('versions')) return 's3:ListBucketVersions';
  if (request.hasQuery('uploads')) return 's3:ListBucketMultipartUploads';
  if (request.hasQuery('location')) return 's3:GetBucketLocation';
  return 's3:ListBucket';
}

const versioned = (request, plain, version) => (request.hasQuery('versionId') ? version : plain);

function objectAction(request) {
  const { method } = request;
  if (request.hasQuery('uploadId')) {
    if (method === 'GET') return 's3:ListMultipartUploadParts';
    if (method === 'DELETE') return 's3:AbortMultipartUpload';
    return 's3:PutObject';
  }
  if (request.hasQuery('tagging')) {
    const verb = { GET: 'Get', PUT: 'Put', DELETE: 'Delete' }[method] ?? 'Get';
    return versioned(request, `s3:${verb}ObjectTagging`, `s3:${verb}ObjectVersionTagging`);
  }
  if (request.hasQuery('acl')) {
    if (method === 'PUT') return versioned(request, 's3:PutObjectAcl', 's3:PutObjectVersionAcl');
    return versioned(request, 's3:GetObjectAcl', 's3:GetObjectVersionAcl');
  }
  if (method === 'GET' || method === 'HEAD') {
    return versioned(request, 's3:GetObject', 's3:GetObjectVersion');
  }
  if (method === 'DELETE') return versioned(request, 's3:DeleteObject', 's3:DeleteObjectVersion');
  return 's3:PutObject';
}

/** The resource of `bucket`, or of an object in it. */
export const resourceOf = (bucket, key = null) =>
  key === null ? `${ARN}${bucket}` : `${ARN}${bucket}/${key}`;

/**
 * The checks of a request on `bucket` (and `key`, `''` for the bucket):
 * `{ bucket, action, resource, prefix }` each; `source` is the
 * `[bucket, key]` a copy reads, or `null`.
 */
export function checksOf(request, bucket, key, source = null) {
  if (key === '') {
    const action = bucketAction(request);
    if (action === null) return [];
    const prefix = request.queryValue('prefix');
    return [{ bucket, action, resource: resourceOf(bucket), prefix }];
  }
  const checks = [{ bucket, action: objectAction(request), resource: resourceOf(bucket, key) }];
  if (source !== null) {
    const [from, name] = source;
    checks.push({ bucket: from, action: 's3:GetObject', resource: resourceOf(from, name) });
  }
  return checks;
}

/**
 * Decides one check: an explicit `Deny` refuses; otherwise an
 * authenticated request (or any, when the server has no credentials) is
 * allowed, an anonymous one only when an `Allow` matches. `statements` is
 * the policy of the bucket, or `null`.
 */
export function authorize(statements, check, context) {
  const decision = statements === null ? null : evaluate(statements, check, context);
  if (decision === 'deny' || (context.anonymous && decision !== 'allow')) throw accessDenied();
}
