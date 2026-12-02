// The sub-resources of the S3 REST API (issue #216, features-spec.md
// sections 2.2 and 2.3): the bucket configurations (`?versioning`,
// `?policy`, `?cors`, `?lifecycle`, `?tagging`), the canned ACLs of buckets
// and objects and the tags of objects. The configurations are kept by
// `FeatureObjectStore` (s3-feature.js) as hidden objects.

import { trimRust } from './graphql-json.js';
import { owner, OWNER } from './s3-api-list.js';
import { parseCors } from './s3-cors.js';
import { versioningXml } from './s3-feature.js';
import { Response } from './s3-http.js';
import { parseLifecycle } from './s3-lifecycle.js';
import { parsePolicy } from './s3-policy.js';
import { S3Error } from './s3-store.js';
import { MAX_BUCKET_TAGS, MAX_OBJECT_TAGS, parseTagXml, tagXml } from './s3-tags.js';
import { malformed, parseBody, Writer } from './s3-xml.js';

/** The configurations a bucket keeps; `acl` is answered, not kept. */
export const BUCKET_CONFIGS = ['versioning', 'policy', 'cors', 'lifecycle', 'tagging', 'acl'];

export const methodNotAllowed = () =>
  new S3Error(
    'MethodNotAllowed',
    405,
    'The specified method is not allowed against this resource.',
  );

/** `response` with `x-amz-version-id` when the object has a version id. */
export const withVersion = (response, versionId) =>
  versionId === null || versionId === undefined
    ? response
    : response.withHeader('x-amz-version-id', versionId);

const MISSING = {
  policy: ['NoSuchBucketPolicy', 'The bucket policy does not exist'],
  cors: ['NoSuchCORSConfiguration', 'The CORS configuration does not exist'],
  lifecycle: ['NoSuchLifecycleConfiguration', 'The lifecycle configuration does not exist'],
  tagging: ['NoSuchTagSet', 'The TagSet does not exist'],
};

/** The canonical `VersioningConfiguration` of a `PUT ?versioning` body. */
function versioningOf(body) {
  const root = parseBody(body);
  if (root.name !== 'VersioningConfiguration') throw malformed();
  if (trimRust(root.textOf('MfaDelete') ?? '') === 'Enabled') {
    throw S3Error.invalidArgument('MFA delete is not supported.');
  }
  const status = trimRust(root.textOf('Status') ?? '');
  if (status !== 'Enabled' && status !== 'Suspended') throw malformed();
  return versioningXml(status);
}

/** The document a `PUT` of configuration `name` stores, checked. */
function checked(name, body, bucket) {
  if (name === 'versioning') return versioningOf(body);
  if (name === 'policy') parsePolicy(body, bucket);
  else if (name === 'cors') parseCors(parseBody(body));
  else if (name === 'lifecycle') parseLifecycle(parseBody(body));
  else parseTagXml(parseBody(body), MAX_BUCKET_TAGS);
  return Buffer.from(body).toString('utf8');
}

/** `GET`, `PUT` and `DELETE` of bucket configuration `name` (`acl` included). */
export async function bucketConfig(call, name) {
  const { store, request, bucket } = call;
  if (name === 'acl') return acl(request, () => store.headBucket(bucket));
  const method = request.method;
  if (method === 'GET') {
    const text = await store.getBucketConfig(bucket, name);
    if (text === null && name === 'versioning') {
      return Response.xml(200, new Writer('VersioningConfiguration').finish());
    }
    if (text === null) throw new S3Error(MISSING[name][0], 404, MISSING[name][1]);
    if (name !== 'policy') return Response.xml(200, text);
    return new Response(200)
      .withHeader('Content-Type', 'application/json')
      .withBody(Buffer.from(text, 'utf8'));
  }
  if (method === 'PUT') {
    await store.putBucketConfig(bucket, name, checked(name, request.body, bucket));
    return new Response(200);
  }
  if (method === 'DELETE' && name !== 'versioning') {
    await store.deleteBucketConfig(bucket, name);
    return new Response(204);
  }
  throw methodNotAllowed();
}

const CANNED = ['private', 'bucket-owner-full-control'];

const aclNotSupported = () =>
  new S3Error('AccessControlListNotSupported', 400, 'The bucket does not allow ACLs');

/**
 * `GET ?acl` (the owner with `FULL_CONTROL`) and `PUT ?acl` (only the
 * owner-only canned ACLs) of a bucket or object that `head` checks.
 */
export async function acl(request, head) {
  await head();
  if (request.method === 'PUT') {
    const canned = request.header('x-amz-acl');
    const grants = request.headers.some(([name]) => name.startsWith('x-amz-grant-'));
    if (request.body.length > 0 || grants || (canned !== null && !CANNED.includes(canned))) {
      throw aclNotSupported();
    }
    return new Response(200);
  }
  if (request.method !== 'GET') throw methodNotAllowed();
  const xml = owner(new Writer('AccessControlPolicy'));
  xml.start('AccessControlList').start('Grant');
  xml.raw(
    '<Grantee xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xsi:type="CanonicalUser">',
  );
  xml.leaf('ID', OWNER).leaf('DisplayName', OWNER);
  xml.raw('</Grantee>');
  xml.leaf('Permission', 'FULL_CONTROL');
  return Response.xml(200, xml.finish());
}

/** `GET`, `PUT` and `DELETE ?tagging` of an object (and `?versionId`). */
export async function objectTagging(call) {
  const { store, request, bucket, key } = call;
  const options = { versionId: request.queryValue('versionId') };
  const method = request.method;
  if (method === 'GET') {
    const [tags, versionId] = await store.getTagging(bucket, key, options);
    return withVersion(Response.xml(200, tagXml(tags)), versionId);
  }
  if (method === 'PUT') {
    const tags = parseTagXml(parseBody(request.body), MAX_OBJECT_TAGS);
    return withVersion(new Response(200), await store.putTagging(bucket, key, tags, options));
  }
  if (method === 'DELETE') {
    return withVersion(new Response(204), await store.deleteTagging(bucket, key, options));
  }
  throw methodNotAllowed();
}

/** `GET` and `PUT ?acl` of an object (and `?versionId`). */
export const objectAcl = ({ data, request, bucket, key }) =>
  acl(request, () =>
    data.headObject(bucket, key, {
      versionId: request.queryValue('versionId'),
    }),
  );
