// Dashboard login through an OIDC issuer: authorization code + PKCE, id_token checks, group-to-scope mapping.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { makeKeys, signJwt } from '../../fffleet/test/fake-issuer.js';
import { createOrchestrator } from '../src/orchestrator.js';
import { createOidcLogin, parseGroupMap } from '../src/oidc-login.js';

const CLIENT = { id: 'fleet-dash', secret: 'dash-secret' };
const keys = makeKeys('idp1');
let issuer;
let idp;
const codes = new Map(); // code -> { challenge, nonce, sub, groups, redirect }
let orch;

function readBody(req) {
  return new Promise(resolve => {
    let raw = '';
    req.on('data', c => (raw += c));
    req.on('end', () => resolve(raw));
  });
}

before(async () => {
  idp = createServer(async (req, res) => {
    const url = new URL(req.url, 'http://x');
    const json = (status, body) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    if (url.pathname === '/.well-known/openid-configuration') {
      return json(200, {
        issuer, authorization_endpoint: `${issuer}/authorize`, token_endpoint: `${issuer}/token`, jwks_uri: `${issuer}/jwks`,
      });
    }
    if (url.pathname === '/jwks') return json(200, { keys: [keys.jwk] });
    if (url.pathname === '/authorize') {
      // Auto-approves: the "user" is chosen by the test through the `as` parameter.
      const code = randomUUID();
      const who = url.searchParams.get('as') ?? 'alice';
      codes.set(code, {
        challenge: url.searchParams.get('code_challenge'),
        nonce: url.searchParams.get('nonce'),
        sub: who,
        groups: who === 'nobody' ? ['other'] : ['fleet-admins'],
        redirect: url.searchParams.get('redirect_uri'),
      });
      const back = new URL(url.searchParams.get('redirect_uri'));
      back.searchParams.set('code', code);
      back.searchParams.set('state', url.searchParams.get('state'));
      res.writeHead(302, { location: back.href });
      return res.end();
    }
    if (url.pathname === '/token' && req.method === 'POST') {
      const p = Object.fromEntries(new URLSearchParams(await readBody(req)));
      const basic = (req.headers.authorization ?? '').replace('Basic ', '');
      const [id, secret] = Buffer.from(basic, 'base64').toString().split(':');
      const entry = codes.get(p.code);
      codes.delete(p.code);
      if (id !== CLIENT.id || secret !== CLIENT.secret || !entry) return json(401, { error: 'invalid_client' });
      const challenge = createHash('sha256').update(p.code_verifier).digest('base64url');
      if (challenge !== entry.challenge) return json(400, { error: 'invalid_grant' });
      const now = Math.floor(Date.now() / 1000);
      const id_token = signJwt({ iss: issuer, sub: entry.sub, aud: CLIENT.id, exp: now + 300, iat: now, nonce: entry.nonce, groups: entry.groups }, { keys });
      return json(200, { id_token, token_type: 'Bearer' });
    }
    json(404, {});
  });
  await new Promise(r => idp.listen(0, '127.0.0.1', r));
  issuer = `http://127.0.0.1:${idp.address().port}`;

  orch = createOrchestrator({
    port: 0,
    host: '127.0.0.1',
    sweepMs: 50,
    oidcLogin: {
      issuer, clientId: CLIENT.id, clientSecret: CLIENT.secret,
      redirectUri: 'http://fleet.example/fleet/v1/auth/oidc/callback',
      uiUrl: 'http://fleet.example/fleet/ui/',
      groupMap: 'fleet-admins=admin,fleet-viewers=metrics',
    },
  });
  await orch.start();
  // Tests fetch through the local server, so the redirect URI stays a fixed public name and the callback is driven by hand.
});

after(async () => {
  await orch?.stop();
  await new Promise(r => idp.close(r));
});

// Follows the login by hand: orchestrator -> provider (auto-approve) -> orchestrator callback.
async function login(as) {
  const base = orch.url;
  const start = await fetch(`${base}/v1/auth/oidc/login`, { redirect: 'manual' });
  assert.equal(start.status, 302);
  const authorize = new URL(start.headers.get('location'));
  assert.equal(authorize.searchParams.get('code_challenge_method'), 'S256');
  assert.ok(authorize.searchParams.get('nonce'));
  authorize.searchParams.set('as', as);
  const toCallback = await fetch(authorize.href, { redirect: 'manual' });
  const callback = new URL(toCallback.headers.get('location'));
  // The redirect URI is the public name; send the callback to the local orchestrator with the same query.
  const local = await fetch(`${base}/v1/auth/oidc/callback${callback.search}`, { redirect: 'manual' });
  return new URL(local.headers.get('location'));
}

test('the methods endpoint advertises OIDC login', async () => {
  const res = await fetch(`${orch.url}/v1/auth/methods`);
  assert.deepEqual(await res.json(), { password: true, oidc: true });
});

test('a user whose group maps to a scope gets a token that works, and the fragment carries it', async () => {
  const where = await login('alice');
  assert.equal(where.origin + where.pathname, 'http://fleet.example/fleet/ui/');
  const token = new URLSearchParams(where.hash.slice(1)).get('token');
  assert.ok(token, 'the token is in the fragment');
  const workers = await fetch(`${orch.url}/v1/workers`, { headers: { authorization: `Bearer ${token}` } });
  assert.equal(workers.status, 200);
});

test('a user without a mapped group is refused with a fragment error and no token', async () => {
  const where = await login('nobody');
  assert.equal(new URLSearchParams(where.hash.slice(1)).get('oidc_error'), 'no_access');
  assert.equal(new URLSearchParams(where.hash.slice(1)).get('token'), null);
});

test('a callback with an unknown or reused state is refused', async () => {
  const res = await fetch(`${orch.url}/v1/auth/oidc/callback?code=x&state=unknown`, { redirect: 'manual' });
  assert.equal(new URL(res.headers.get('location')).hash, '#oidc_error=expired_or_unknown_state');
});

test('without a token the protected API still refuses', async () => {
  const res = await fetch(`${orch.url}/v1/workers`);
  assert.equal(res.status, 401);
});

test('group map parsing accepts only fffleet scopes', () => {
  assert.equal(parseGroupMap('a=admin,b=jobs').get('b'), 'jobs');
  assert.throws(() => parseGroupMap('a=superuser'), /must map to one of/);
});

test('createOidcLogin refuses a discovery issuer that differs from the configured one', async () => {
  const login = createOidcLogin({
    issuer: 'https://idp.example', clientId: 'c', clientSecret: 's', redirectUri: 'https://x/v1/auth/oidc/callback',
    signer: { sign: () => 'x' }, fetch: async () => ({ ok: true, json: async () => ({ issuer: 'https://evil.example' }) }),
  });
  await assert.rejects(login.start(), /is not the configured issuer/);
});
