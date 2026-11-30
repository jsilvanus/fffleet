import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { createAuthenticator, createExternalIssuer, createTokenVerifier, parseScopeMap, createRemoteKeySet, createTokenSigner, loadSigningKey } from '../src/auth.js';
import { makeKeys, signJwt, startIssuer } from './fake-issuer.js';

const issuer = await startIssuer();
after(() => issuer.close());

const req = bearer => ({ headers: bearer ? { authorization: `Bearer ${bearer}` } : {} });
const now = () => Math.floor(Date.now() / 1000);
const external = () => createExternalIssuer({ issuer: issuer.issuer, jwksUrl: issuer.jwksUrl, audience: 'orch' });
const good = (extra = {}) => issuer.mint({ sub: 'app', aud: 'orch', scope: 'fleet:submit', ...extra });

test('an external RS256 token gives a principal with mapped scopes', async () => {
  const auth = createAuthenticator({ external: external() });
  const who = await auth(req(good()));
  assert.equal(who.sub, 'app');
  assert.deepEqual([...who.scopes], ['jobs']);
  assert.equal(who.admin, false);
  assert.equal(who.all, false);
  const both = await auth(req(good({ scope: 'fleet:work fleet:metrics unknown:thing' })));
  assert.deepEqual([...both.scopes].sort(), ['metrics', 'worker'], 'unmapped scopes are dropped');
  const dispatch = await auth(req(good({ scope: 'fleet:dispatch' })));
  assert.equal(dispatch.all, true);
  assert.ok(dispatch.scopes.has('jobs'));
  assert.equal((await auth(req(good({ scope: 'fleet:admin' })))).admin, true);
});

test('an external token without credentials configured is not open, and bad tokens are refused', async () => {
  const auth = createAuthenticator({ external: external() });
  assert.equal(await auth(req()), null);
  assert.equal(await auth(req('nonsense')), null);
  assert.equal(await auth(req(good({ iss: 'https://other.example' }))), null, 'wrong issuer');
  assert.equal(await auth(req(good({ aud: 'other' }))), null, 'wrong audience');
  assert.equal(await auth(req(good({ aud: ['x', 'orch'] }))) !== null, true, 'aud may be an array holding ours');
  assert.equal(await auth(req(good({ exp: now() - 3600 }))), null, 'expired');
  assert.equal(await auth(req(good({ nbf: now() + 3600 }))), null, 'not yet valid');
  const stranger = makeKeys('k1');
  assert.equal(await auth(req(signJwt({ iss: issuer.issuer, sub: 'a', aud: 'orch', scope: 'fleet:admin', exp: now() + 60 }, { keys: stranger }))), null, 'signed by another key with a known kid');
  assert.equal(await auth(req(signJwt({ iss: issuer.issuer, sub: 'a', aud: 'orch', scope: 'fleet:admin', exp: now() + 60 }, { keys: { ...issuer.keys, kid: 'unknown' } }))), null, 'unknown kid');
});

test('algorithm confusion is refused: none, HS256 keyed with the public key, and a missing alg', async () => {
  const auth = createAuthenticator({ external: external() });
  const claims = { iss: issuer.issuer, sub: 'a', aud: 'orch', scope: 'fleet:admin', exp: now() + 60 };
  assert.equal(await auth(req(signJwt(claims, { keys: issuer.keys, alg: 'none' }))), null);
  const pem = issuer.keys.publicKey.export({ type: 'spki', format: 'pem' });
  assert.equal(await auth(req(signJwt(claims, { keys: issuer.keys, alg: 'HS256', secret: pem }))), null);
  const header = Buffer.from(JSON.stringify({ kid: 'k1' })).toString('base64url');
  assert.equal(await auth(req(`${header}.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.AAAA`)), null);
});

test('an RS256 token is not accepted by a verifier that only allows EdDSA, and an own EdDSA token still works next to an external issuer', async () => {
  const eddsaOnly = createTokenVerifier({ getKey: createRemoteKeySet(issuer.jwksUrl), issuer: issuer.issuer });
  assert.equal(await eddsaOnly(good()), null);
  const signer = createTokenSigner({ privateKey: loadSigningKey(null) });
  const verifyOwn = createTokenVerifier({ getKey: kid => (kid === signer.kid ? signer.publicKey : null) });
  const auth = createAuthenticator({ verify: verifyOwn, external: external() });
  const own = await auth(req(signer.sign({ sub: 'local', scope: ['jobs'] })));
  assert.equal(own.sub, 'local');
  assert.equal((await auth(req(good()))).sub, 'app');
});

test('a static token keeps working beside an external issuer', async () => {
  const auth = createAuthenticator({ token: 'static', external: external() });
  assert.equal((await auth(req('static'))).admin, true);
  assert.equal(await auth(req('wrong')), null);
});

test('keys survive a short outage of the issuer', async () => {
  let down = false;
  const calls = [];
  const f = async url => {
    calls.push(url);
    if (down) throw new Error('issuer down');
    return fetch(url);
  };
  const getKey = createRemoteKeySet(issuer.jwksUrl, { fetch: f, minRefreshMs: 0 });
  assert.ok(await getKey('k1'));
  down = true;
  assert.ok(await getKey('k1'), 'cached key still served');
  assert.equal(await getKey('k2'), null, 'unknown kid during the outage is just refused');
});

test('scope maps: defaults, custom pairs and bad targets', () => {
  assert.equal(parseScopeMap().get('fleet:submit'), 'jobs');
  assert.equal(parseScopeMap('x:run=jobs, x:own=worker').get('x:own'), 'worker');
  assert.equal(parseScopeMap({ a: 'admin' }).get('a'), 'admin');
  assert.throws(() => parseScopeMap('a=superuser'), /must map to one of/);
  assert.throws(() => createExternalIssuer({ issuer: 'x' }), /needs issuer, jwksUrl and audience/);
});
