// The harness of the S3 feature tests (issue #216): a feature store over a
// links catalog, request contexts, the requests themselves and the documents
// they send.
import { LinkStorage } from '../../src/link-storage.js';
import { apiSettings, handle } from '../../src/s3-api.js';
import { MemoryBlobStore } from '../../src/s3-blob.js';
import { LinksObjectStore } from '../../src/s3-catalog.js';
import { FeatureObjectStore } from '../../src/s3-feature.js';
import { Request } from '../../src/s3-http.js';

export const DAY = 1000;

/** A feature store over a links catalog: `{ store, inner, clock, logs }`. */
export function features(options = {}) {
  const inner = new LinksObjectStore(LinkStorage.inMemory(), new MemoryBlobStore()).withMinPartSize(
    3,
  );
  const clock = { offset: 0 };
  const logs = [];
  const store = new FeatureObjectStore(inner, {
    lifecycleEvery: 10 * DAY,
    lifecycleDay: DAY,
    log: (line) => logs.push(line),
    now: () => Date.now() + clock.offset,
    ...options,
  });
  return { store, inner, clock, logs };
}

export const ANONYMOUS = {
  anonymous: true,
  accessKey: null,
  sourceIp: '10.0.0.1',
  secure: false,
  hasCredentials: true,
};
export const user = (accessKey, secure = false) => ({
  anonymous: false,
  accessKey,
  sourceIp: '10.0.0.1',
  secure,
  hasCredentials: true,
});

/** The response of a request to `store`, with its body as `text`. */
export async function call(store, method, target, { headers = [], body = '', context } = {}) {
  const question = target.indexOf('?');
  const request = new Request({
    method,
    rawPath: question < 0 ? target : target.slice(0, question),
    rawQuery: question < 0 ? '' : target.slice(question + 1),
    headers,
    body: Buffer.from(body),
  });
  if (context !== undefined) request.context = context;
  const response = await handle(store, apiSettings(), request);
  return Object.assign(response, { text: response.body.toString('utf8') });
}

export const versioning = (status, extra = '') =>
  `<VersioningConfiguration><Status>${status}</Status>${extra}</VersioningConfiguration>`;

export const tagging = (...pairs) =>
  `<Tagging><TagSet>${pairs.map(([key, value]) => `<Tag><Key>${key}</Key><Value>${value}</Value></Tag>`).join('')}</TagSet></Tagging>`;

/** An object that forwards every method to `target` until a test replaces it. */
export const delegate = (target) =>
  new Proxy(
    {},
    {
      get: (own, name) =>
        name in own
          ? own[name]
          : typeof target[name] === 'function'
            ? target[name].bind(target)
            : target[name],
    },
  );

export const codeOf = (response) => /<Code>([^<]*)<\/Code>/.exec(response.text)?.[1] ?? null;

export const versionsOf = (text) =>
  [
    ...text.matchAll(
      /<(Version|DeleteMarker)><Key>([^<]*)<\/Key><VersionId>([^<]*)<\/VersionId><IsLatest>(true|false)<\/IsLatest>/g,
    ),
  ].map(([, kind, key, versionId, latest]) => [kind, key, versionId, latest === 'true']);
