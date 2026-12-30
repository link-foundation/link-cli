import assert from 'node:assert/strict';
import test from 'node:test';
import { NPM_WORKFLOWS, verifyNpmTrust } from './verify-npm-trust.mjs';

test('npm trust verification exchanges OIDC credentials without publishing or using a secret', async () => {
  const requests = [];
  await verifyNpmTrust('@link-foundation/link-cli-client', {
    env: {
      ACTIONS_ID_TOKEN_REQUEST_URL: 'https://example.test/oidc?existing=value',
      ACTIONS_ID_TOKEN_REQUEST_TOKEN: 'runner-token',
    },
    fetch: async (url, options) => {
      requests.push({ url: String(url), ...options });
      return Response.json(
        requests.length === 1 ? { value: 'oidc-token' } : { token: 'temporary-npm-token' },
      );
    },
  });
  assert.equal(requests.length, 2);
  const oidc = new URL(requests[0].url);
  assert.equal(oidc.searchParams.get('audience'), 'npm:registry.npmjs.org');
  assert.equal(oidc.searchParams.get('existing'), 'value');
  assert.equal(requests[0].headers.Authorization, 'Bearer runner-token');
  assert.equal(
    requests[1].url,
    'https://registry.npmjs.org/-/npm/v1/oidc/token/exchange/package/%40link-foundation%2Flink-cli-client',
  );
  assert.equal(requests[1].method, 'POST');
  assert.equal(requests[1].headers.Authorization, 'Bearer oidc-token');
});

test('npm trust verification fails clearly when OIDC or the registry policy is missing', async () => {
  await assert.rejects(verifyNpmTrust('package', { env: {} }), /id-token: write/);
  const env = {
    ACTIONS_ID_TOKEN_REQUEST_URL: 'https://example.test/oidc',
    ACTIONS_ID_TOKEN_REQUEST_TOKEN: 'runner',
  };
  for (const [response, error] of [
    [new Response('', { status: 403 }), /OIDC.*403/],
    [Response.json({}), /OIDC.*token/],
  ]) {
    await assert.rejects(verifyNpmTrust('package', { env, fetch: async () => response }), error);
  }
  for (const response of [new Response('', { status: 404 }), Response.json({})]) {
    let calls = 0;
    await assert.rejects(
      verifyNpmTrust('package', {
        env,
        fetch: async () => (++calls === 1 ? Response.json({ value: 'oidc' }) : response),
      }),
      /npm.*trusted publisher/,
    );
  }
});

test('npm trust failures name the workflow each package is published from', async () => {
  const env = {
    ACTIONS_ID_TOKEN_REQUEST_URL: 'https://example.test/oidc',
    ACTIONS_ID_TOKEN_REQUEST_TOKEN: 'runner',
  };
  for (const [packageName, workflow] of Object.entries(NPM_WORKFLOWS)) {
    let calls = 0;
    await assert.rejects(
      verifyNpmTrust(packageName, {
        env,
        fetch: async () =>
          ++calls === 1 ? Response.json({ value: 'oidc' }) : new Response('', { status: 404 }),
      }),
      (error) => error.message.includes(workflow) && error.message.includes(packageName),
    );
  }
  assert.deepEqual(Object.values(NPM_WORKFLOWS), ['js-client.yml', 'js-server.yml']);
});

test('npm OIDC exchange distinguishes a package unavailable publicly, a missing trust mapping and an outage', async () => {
  const env = {
    ACTIONS_ID_TOKEN_REQUEST_URL: 'https://example.test/oidc',
    ACTIONS_ID_TOKEN_REQUEST_TOKEN: 'runner',
  };
  const name = '@link-foundation/link-cli-server';
  for (const [exchange, metadata, expected] of [
    [
      404,
      404,
      /first public version or make the existing package public.+gh workflow run js-server\.yml --ref main -f verify_trusted_publishing=true/,
    ],
    [401, undefined, /HTTP 401.+settings.+js-server/],
    [403, undefined, /HTTP 403.+settings.+js-server/],
    [404, 200, /settings.+js-server\.yml.+publish directly/],
    [404, 503, /lookup was inconclusive \(503\)/],
    [429, undefined, /HTTP 429.+registry availability/],
  ]) {
    const requests = [];
    await assert.rejects(
      verifyNpmTrust(name, {
        env,
        fetch: async (url, options) => {
          requests.push({ url: String(url), options });
          if (requests.length === 1) return Response.json({ value: 'oidc' });
          return new Response('', { status: requests.length === 2 ? exchange : metadata });
        },
      }),
      expected,
    );
    assert.equal(requests.length, metadata === undefined ? 2 : 3);
    if (metadata !== undefined) {
      assert.equal(requests[2].url, `https://registry.npmjs.org/${encodeURIComponent(name)}`);
      assert.equal(requests[2].options.headers, undefined);
    }
  }
});
